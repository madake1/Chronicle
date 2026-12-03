import { constrainView, describe, formatYear, zoomView } from '../../public/chronology.mjs';
import { layoutTimeline, timelineTicks } from '../../public/timeline-layout.mjs';
import { projectSpacetimeRows } from '../../public/spacetime-projection.mjs';

export function mobileTimelineRows(works, notes, tags) {
  return projectSpacetimeRows(works, notes, tags, work => (work.segments ?? []).map((segment, index) => {
    const { end, ...rest } = segment;
    return { ...rest, ...(segment.kind === 'point' || end === undefined ? {} : { end }),
      id: segment.id ?? 'mobile-position-' + index };
  })).rows;
}

const yearLabel = row => row.start === undefined ? '年代未知' : describe(row);
const title = row => row.title || '无标题知识';
const node = (tag, text, css) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (css) el.className = css;
  return el;
};

export function mountTimeline({ axis, range, group, unknown, open, fit, zoomIn, zoomOut }) {
  let rows = [];
  let bounds;
  let home;
  let view;
  let drag;
  let blockedClick = false;
  let grouped;

  function entry(row) {
    const button = node('button', title(row), 'axis-entry');
    button.append(node('small', yearLabel(row)));
    button.onclick = () => { if (!blockedClick) open(row.entityType, row.entityId.split(':').slice(1).join(':')); };
    return button;
  }
  function renderGroup() {
    group.replaceChildren();
    if (!grouped) return;
    const close = node('button', '关闭聚合列表');
    close.onclick = () => { grouped = null; renderGroup(); };
    group.append(node('h3', '同一时段的标注'), close, ...grouped.map(entry));
    close.focus({ preventScroll: true });
  }
  function render() {
    if (!axis.clientWidth) return;
    axis.replaceChildren();
    if (!view) {
      range.textContent = '暂无带年代的标注';
      return;
    }
    const [left, right] = view;
    const width = axis.clientWidth;
    range.textContent = formatYear(Math.ceil(left)) + ' — ' + formatYear(Math.floor(right));
    const ruler = node('div', undefined, 'axis-ruler');
    const { major, minor } = timelineTicks(left, right, width);
    const place = value => (value - left) / (right - left) * 100;
    for (const year of minor) {
      const tick = node('i');
      tick.style.left = place(year) + '%';
      ruler.append(tick);
    }
    for (const year of major) {
      const tick = node('span', formatYear(year));
      tick.style.left = 'clamp(2.5rem, ' + place(year) + '%, calc(100% - 2.5rem))';
      ruler.append(tick);
    }
    axis.append(ruler);
    const layout = layoutTimeline(rows, view, width);
    for (const side of ['work', 'knowledge']) {
      const band = node('div', undefined, 'axis-band ' + side);
      band.append(node('h3', side === 'work' ? '作品' : '知识'));
      const laneCount = side === 'work' ? layout.workLanes : layout.knowledgeLanes;
      const clusters = layout.clusters.filter(cluster => cluster.side === side);
      band.style.height = 36 + 58 * laneCount + (clusters.length ? 47 : 0) + 'px';
      for (const item of layout.items.filter(item => item.side === side)) {
        const mark = node('span', undefined, item.start === item.end ? 'axis-point' : 'axis-span');
        const top = 28 + item.lane * 58;
        Object.assign(mark.style, { left: item.start + 'px', width: Math.max(5, item.end - item.start) + 'px', top: top + 'px' });
        const button = entry(item.row);
        Object.assign(button.style, { left: item.card + 'px', width: item.cardWidth + 'px', top: top + 7 + 'px' });
        band.append(mark, button);
      }
      for (const cluster of clusters) {
        const button = node('button', '+' + cluster.rows.length, 'axis-cluster');
        button.setAttribute('aria-label', '展开 ' + cluster.rows.length + ' 条密集标注');
        Object.assign(button.style, { left: 'clamp(1.6rem, ' + cluster.x + 'px, calc(100% - 1.6rem))', top: 30 + 58 * laneCount + 'px' });
        button.onclick = () => {
          if (!blockedClick) { grouped = cluster.rows; renderGroup(); }
        };
        band.append(button);
      }
      axis.append(band);
    }
  }

  function change(next) {
    view = next;
    grouped = null;
    renderGroup();
    render();
  }
  zoomIn.onclick = () => { if (view) change(zoomView(view, .65, .5, bounds)); };
  zoomOut.onclick = () => { if (view) change(zoomView(view, 1.5, .5, bounds)); };
  fit.onclick = () => change(home);
  axis.onkeydown = event => {
    if (!view || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const offset = (view[1] - view[0]) * .2 * (event.key === 'ArrowLeft' ? -1 : 1);
    change(constrainView(view.map(year => year + offset), bounds));
  };
  axis.onpointerdown = event => {
    blockedClick = false;
    if (view && event.button === 0) drag = { id: event.pointerId, start: event.clientX, view };
  };
  axis.onpointermove = event => {
    if (!drag || drag.id !== event.pointerId) return;
    const delta = drag.start - event.clientX;
    if (!blockedClick && Math.abs(delta) < 7) return;
    if (!blockedClick) {
      blockedClick = true;
      axis.setPointerCapture(event.pointerId);
    }
    const years = delta / axis.clientWidth * (drag.view[1] - drag.view[0]);
    change(constrainView(drag.view.map(year => year + years), bounds));
  };
  axis.onpointerup = axis.onpointercancel = () => {
    drag = null;
    setTimeout(() => { blockedClick = false; }, 0);
  };
  new ResizeObserver(render).observe(axis);

  return {
    update(next) {
      rows = next;
      const limits = rows.reduce(([min, max], row) => row.start === undefined ? [min, max] :
        [Math.min(min, row.start), Math.max(max, row.end ?? row.start)], [Infinity, -Infinity]);
      if (Number.isFinite(limits[0])) {
        const padding = Math.max(2, Math.ceil((limits[1] - limits[0]) * .06));
        home = [limits[0] - padding, limits[1] + padding];
        bounds = [Math.min(-99999, home[0]), Math.max(100000, home[1])];
        view = view ? constrainView(view, bounds) : home;
      } else view = home = undefined;
      const undated = rows.filter(row => row.start === undefined);
      unknown.replaceChildren(...(undated.length ? [node('h3', '年代未知'), ...undated.map(entry)] : []));
      render();
    },
    render,
  };
}
