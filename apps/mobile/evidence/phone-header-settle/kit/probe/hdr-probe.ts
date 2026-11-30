// Temporary proof instrumentation; never committed.
// Each animation frame, measures the shell header overlay, the tab root's
// reserved header space and the first chat row in window coordinates, and
// logs one HDRPROBE line whenever any of them changes. It uses console.warn:
// release builds suppress console.log output.
export const probe: { header?: any; space?: any; row?: any; standIn?: boolean } = {};
const measure = (view: any) => new Promise<number[] | null>((resolve) => {
    if (!view?.measureInWindow) return resolve(null);
    view.measureInWindow((x: number, y: number, w: number, h: number) =>
        resolve(w || h ? [Math.round(x), Math.round(y), Math.round(w), Math.round(h)] : null));
});
let frame = 0; let last = '';
const tick = async () => {
    const [h, s, r] = await Promise.all([measure(probe.header), measure(probe.space), measure(probe.row)]);
    const c = probe.standIn ? 1 : 0;
    const key = JSON.stringify([h, s, r, c]);
    if (key !== last) { last = key; console.warn('HDRPROBE ' + JSON.stringify({ f: frame, t: Math.round(performance.now()), h, s, r, c })); }
    frame++;
    requestAnimationFrame(tick);
};
requestAnimationFrame(tick);
