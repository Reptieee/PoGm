/** Draws a small rounded scroll bar beside a list whose own bar is hidden. CSS cannot make a round one in Firefox on Windows. thumb: an element that lies over the same area. */
export function slimBar(list, thumb) {
  const gap = 12; // stays clear of the rounded corners
  const size = () => { const room = list.clientHeight - 2 * gap, height = Math.max(28, room * list.clientHeight / list.scrollHeight); return { height, way: room - height, hidden: list.scrollHeight - list.clientHeight }; };
  const draw = () => {
    const { height, way, hidden } = size();
    thumb.hidden = hidden < 2;
    thumb.style.height = height + 'px';
    thumb.style.transform = `translateY(${gap + way * list.scrollTop / Math.max(1, hidden)}px)`;
  };
  list.addEventListener('scroll', draw, { passive: true });
  new ResizeObserver(draw).observe(list);
  new MutationObserver(draw).observe(list, { childList: true, subtree: true, characterData: true, attributeFilter: ['hidden'] });
  thumb.addEventListener('pointerdown', e => {
    const from = e.clientY, top = list.scrollTop, { way, hidden } = size();
    thumb.setPointerCapture(e.pointerId);
    thumb.onpointermove = m => { list.scrollTop = top + (m.clientY - from) * hidden / way; };
    thumb.onpointerup = thumb.onpointercancel = () => { thumb.onpointermove = null; };
    e.preventDefault();
  });
  draw();
}
