// The one bound the transcript's merge rules need, in a module of its own.
//
// It lives here rather than in `./api.ts` because `./turn.ts` is loaded directly by `node --test` (`turn.test.mjs`), where
// only explicit relative `.ts` specifiers resolve: `./api.ts` imports the workspace client, which this run has no bundler
// for. The value is re-exported from `./api.ts`, so a caller still reads it beside the API types and there is one number.

// The relay keeps more than this; the transcript shows the most recent turns, exactly as the legacy workspace does.
export const HISTORY_LIMIT = 30;
