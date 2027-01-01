// Managed workers prepend a RAM instruction. Only its live headroom can
// change between samples. Keep the entire caller prompt and policy verbatim.
export const stablePrompt = text => text.replace(/^(Task RAM limit [^\n]+Current headroom )(?:[0-9]+\.[0-9]{2} GiB|unknown)\./, '$1<sample>.');
