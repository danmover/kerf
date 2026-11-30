// What keeps the 3D view awake (drawing frames) when nothing is being done: run in the page (page.evaluate) on a
// hooked build (hook.cjs puts the view on window.__kerfViewport). The view sleeps once none of these holds (see
// SceneController.idle in src/ui/viewport/scene.ts). An empty list: it has nothing to do.
function whyAwake() {
  const v = window.__kerfViewport;
  if (!v) return ['no 3D view'];
  const why = [];
  const flags = {
    changed: 'the picture starts again', needComposite: 'the picture is put together again', frameMoving: 'something moves', filming: 'a film is made',
    shadersHeld: 'waiting for the card to build shaders', lightingDue: 'a light set waits for the card', maskDirty: 'the selection outline is drawn again',
    camAnim: 'the camera glides', zoomGlide: 'a zoom glides', keyGlide: 'a key turns the view', driving: 'driving the view', growTo: 'growing to fit', visit: 'visiting a change',
    explodeTween: 'exploding', assembly: 'an assembly plays', playing: 'motion plays', outlinesAt: 'outlines to draw together soon', batchSweepAt: 'idle copies to let go soon',
    sortSoonAt: 'copies to sort again soon (rounded edges came)', lodDue: 'close-ups to update', batchesDirty: 'copies to sort again',
  };
  for (const [k, said] of Object.entries(flags)) { const x = v[k]; if (x !== undefined && x !== null && x !== false && x !== 0) why.push(said); }
  if (v.lit === false) why.push('not lit yet');
  if (v.controls?.autoRotate) why.push('turning by itself');
  if (v.shots?.length) why.push(`${v.shots.length} pictures being drawn between frames`);
  if (v.togetherDue?.length) why.push(`${v.togetherDue.length} solids to put together with their rounded edges`);
  if (v.outlines?.busy) why.push('outlines being drawn together');
  if (v.decorTogether?.busy) why.push('decorations being drawn together');
  if (v.bevels?.pending > 0) why.push(`${v.bevels.pending} meshes' rounded edges being found`);
  for (const o of v.overlays ?? []) if (o.busy?.()) why.push(`an overlay is busy (${o.constructor?.name ?? 'overlay'})`);
  if (v.render$?.photoreal) why.push('photoreal is on');
  if (v.pipe && v.pipe.samples < v.pipe.maxSamples) why.push(`picture at ${v.pipe.samples} of ${v.pipe.maxSamples} samples`);
  try { if (v.effectsRunning?.()) why.push('an effect plays on a part'); } catch {}
  return why;
}
module.exports = { whyAwake };
