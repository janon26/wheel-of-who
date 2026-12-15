// Tiny DOM helper shared by the pages. Strings become text nodes and `text`
// sets textContent, so nothing a user typed is ever parsed as markup. `style`
// is refused on purpose: the CSP forbids inline styles, so colours that must
// vary at runtime go on SVG attributes or the canvas, never on a style.

/** Build an element: h('p', { class: 'x', text: 'hi' }, child, 'more text'). */
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'style') throw new Error('inline styles are not allowed; use a class');
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A small coloured dot (for division chips). The colour is an SVG attribute, which the CSP allows. */
export function dot(color) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('class', 'dot');
  svg.setAttribute('aria-hidden', 'true');
  const c = document.createElementNS(SVG_NS, 'circle');
  c.setAttribute('cx', '5');
  c.setAttribute('cy', '5');
  c.setAttribute('r', '5');
  c.setAttribute('fill', color);
  svg.append(c);
  return svg;
}
