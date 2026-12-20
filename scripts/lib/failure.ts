import fs from 'node:fs';

/**
 * Why a build gave up, as the app explains it to riders (`failure.code` in `<dataset>/current.json`).
 * Keep in step with `DataBuildFailureCode` in departs-app `shared/staticData.ts`.
 */
export type FailureCode =
    /** The source did not answer, or answered with an HTTP error. */
    | 'source_unreachable'
    /** The source answered with data that cannot be read: a missing file or column, a broken zip. */
    | 'source_broken'
    /** The data reads, but nothing in it runs on the service days: the operator has not published the next timetable yet. */
    | 'source_expired'
    /** The data reads but is far smaller than it should be; publishing it would wipe out good data. */
    | 'suspicious_data'
    /** Anything else: a fault of this repo. */
    | 'build_error';

/** An error whose cause is known, so the published failure names it. */
export class BuildFailure extends Error {
    readonly code: FailureCode;

    constructor(code: FailureCode, message: string) {
        super(message);
        this.name = 'BuildFailure';
        this.code = code;
    }
}

/** The failure a workflow publishes: its code and one short line riders may read. */
export interface FailureRecord {
    code: FailureCode;
    detail: string;
}

const MAX_DETAIL_LENGTH = 200;

/** Query strings may carry keys, so a published detail never keeps them. */
const scrubDetail = (message: string): string => {
    const line = (message.split('\n')[0] ?? '').replace(/(https?:\/\/[^\s?#]+)[?#]\S*?(?=:?\s|$)/g, '$1').trim();
    return line.length > MAX_DETAIL_LENGTH ? `${line.slice(0, MAX_DETAIL_LENGTH - 1)}…` : line;
};

/** The failure an error stands for: a `BuildFailure` names it, a failed fetch is the source's, the rest ours. */
export function toFailureRecord(err: unknown): FailureRecord {
    if (err instanceof BuildFailure) return { code: err.code, detail: scrubDetail(err.message) };
    if (err instanceof Error) {
        const isNetwork = err.name === 'TimeoutError' || (err instanceof TypeError && err.message === 'fetch failed');
        const isBrokenZip = /zip format|end of central directory|invalid loc header/i.test(err.message);
        const code: FailureCode = isNetwork ? 'source_unreachable' : isBrokenZip ? 'source_broken' : 'build_error';
        return { code, detail: scrubDetail(err.message) };
    }
    return { code: 'build_error', detail: scrubDetail(String(err)) };
}

/**
 * Runs a build's `main`. On failure it logs the error, leaves `FAILURE_FILE` (default `failure.json`) for
 * `data-branch.sh fail` to publish, and exits 1.
 */
export function runBuild(main: () => Promise<void>, label?: string): void {
    main().catch((err: unknown) => {
        console.error(label ? `${label} FAILED:` : 'FAILED:', err);
        fs.writeFileSync(process.env.FAILURE_FILE ?? 'failure.json', `${JSON.stringify(toFailureRecord(err))}\n`);
        process.exit(1);
    });
}
