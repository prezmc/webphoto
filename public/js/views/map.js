// Map view: geotagged photos clustered on a Leaflet map, with a strip of the
// photos currently in view.
import { h, icon, toastError, plural } from '../ui.js';
import { get, post, libraryUrls } from '../api.js';
import { PhotoGrid } from '../components/grid.js';
import { openViewer } from '../components/viewer.js';

let leafletReady = null;
function loadLeaflet() {
  if (leafletReady) return leafletReady;
  const css = (href) => document.head.append(h('link', { rel: 'stylesheet', href }));
  const js = (src) => new Promise((res, rej) => document.head.append(h('script', { src, onLoad: res, onError: () => rej(new Error(`Could not load ${src}`)) })));
  css('/vendor/leaflet/leaflet.css');
  css('/vendor/markercluster/MarkerCluster.css');
  leafletReady = js('/vendor/leaflet/leaflet.js').then(() => js('/vendor/markercluster/leaflet.markercluster.js'));
  return leafletReady;
}

export async function mapView(ctx) {
  const mapEl = h('div.map');
  const countEl = h('span.muted');
  const grid = new PhotoGrid({
    urls: libraryUrls, grouped: false, selectable: false,
    onOpen: (i) => openViewer({ photos: grid.photos, index: i, urls: libraryUrls, mode: 'library', userId: ctx.user.id }),
  });
  const strip = h('div.map-strip', h('div.row', h('h3', 'In this area'), countEl), grid.el);
  ctx.content.append(h('div.page-head', h('div.grow', h('h1', 'Places'), h('p', 'Photos and videos with a location, on the map.'))), h('div.map-wrap', mapEl), strip);
  ctx.content.classList.add('content-map');
  ctx.onCleanup(() => ctx.content.classList.remove('content-map'));

  let data, cfg;
  try {
    [data, cfg] = await Promise.all([get('/api/photos/geo'), get('/api/config'), loadLeaflet()]);
  } catch (e) { toastError(e); return; }
  const L = window.L;
  const points = data.points.map(([id, lat, lng, version, takenAt]) => ({ id, lat, lng, version, takenAt, width: 1, height: 1 }));
  if (!points.length) {
    mapEl.replaceWith(h('div.empty', h('div.art', icon('map')), h('h2', 'No places yet'), h('p', 'Photos taken with location services on will appear here.')));
    strip.remove();
    return;
  }
  const map = L.map(mapEl, { worldCopyJump: true, zoomControl: true, attributionControl: true });
  L.tileLayer(cfg.mapTileUrl, { maxZoom: 19, attribution: cfg.mapAttribution }).addTo(map);

  const thumbIcon = (p, count) => L.divIcon({
    className: 'photo-marker',
    html: `<div class="pm"><img src="${libraryUrls.img(p, 'thumb')}" alt="">${count > 1 ? `<span>${count > 999 ? '999+' : count}</span>` : ''}</div>`,
    iconSize: [56, 56], iconAnchor: [28, 56],
  });
  const cluster = L.markerClusterGroup({
    showCoverageOnHover: false, maxClusterRadius: 70, spiderfyOnMaxZoom: false, zoomToBoundsOnClick: false,
    iconCreateFunction: (c) => {
      const kids = c.getAllChildMarkers();
      return thumbIcon(kids[0].options.photo, kids.length);
    },
  });
  for (const p of points) {
    const m = L.marker([p.lat, p.lng], { icon: thumbIcon(p, 1), photo: p });
    m.on('click', () => openAt([p], 0));
    cluster.addLayer(m);
  }
  cluster.on('clusterclick', (e) => {
    // Zoom in until the cluster splits; at max zoom open the photos instead.
    if (map.getZoom() >= map.getMaxZoom() - 2) openAt(e.layer.getAllChildMarkers().map((m) => m.options.photo), 0);
    else e.layer.zoomToBounds({ padding: [40, 40] });
  });
  map.addLayer(cluster);

  const q = new URLSearchParams(location.search);
  if (q.get('lat') && q.get('lng')) map.setView([+q.get('lat'), +q.get('lng')], 15);
  else map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng])).pad(0.15), { maxZoom: 13 });

  async function openAt(list, i) {
    // Map points are lightweight; fetch summaries for the viewer.
    try {
      const { photos: full } = await post('/api/photos/summaries', { ids: list.slice(0, 1000).map((p) => p.id) });
      openViewer({ photos: full, index: i, urls: libraryUrls, mode: 'library', userId: ctx.user.id });
    } catch (e) { toastError(e); }
  }

  let seq = 0;
  async function updateStrip() {
    const b = map.getBounds();
    const inView = points.filter((p) => b.contains([p.lat, p.lng]));
    countEl.textContent = plural(inView.length, 'item');
    const my = ++seq;
    try {
      const { photos } = await post('/api/photos/summaries', { ids: inView.slice(0, 300).map((p) => p.id) });
      if (my === seq) grid.set(photos);
    } catch {}
  }
  let t = null;
  map.on('moveend', () => { clearTimeout(t); t = setTimeout(updateStrip, 250); });
  updateStrip();
  ctx.onCleanup(() => { map.remove(); grid.destroy(); });
}
