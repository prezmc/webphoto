// Tells administrators when a newer image has been published. Asks the container
// registry which build "latest" is and compares it with this one; nothing about the
// server or its library is sent. It never downloads or installs anything.
import { config } from './config.js';

const HOUR = 3600000;
const MANIFESTS = 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, '
  + 'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json';
const MAX_BYTES = 1024 * 1024;

let latest = null;   // { commit, builtAt }
let checkedAt = null;
let error = null;
let running = null;

// A copy run from source has no build to compare.
const enabled = () => config.updateCheck && config.commit !== 'dev' && !!Date.parse(config.builtAt);

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`The image registry answered ${res.status}`); }
  const chunks = []; let size = 0;
  for await (const c of res.body) {
    if ((size += c.length) > MAX_BYTES) throw new Error('Unexpected answer from the image registry');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readLatest() {
  const base = config.updateRegistry, repo = config.updateImage;
  const { token } = await getJson(`${base}/token?scope=repository:${repo}:pull`);
  const auth = { Authorization: `Bearer ${token}` };
  let m = await getJson(`${base}/v2/${repo}/manifests/latest`, { ...auth, Accept: MANIFESTS });
  if (m.manifests) {
    const real = m.manifests.filter((x) => x.platform?.os === 'linux');
    const arch = process.arch === 'x64' ? 'amd64' : process.arch;
    const mine = real.find((x) => x.platform.architecture === arch) || real[0];
    m = await getJson(`${base}/v2/${repo}/manifests/${mine.digest}`, { ...auth, Accept: MANIFESTS });
  }
  const image = await getJson(`${base}/v2/${repo}/blobs/${m.config.digest}`, auth);
  const vars = Object.fromEntries(image.config.Env.map((e) => { const i = e.indexOf('='); return [e.slice(0, i), e.slice(i + 1)]; }));
  const commit = vars.WEBPHOTO_COMMIT || '', built = Date.parse(vars.WEBPHOTO_BUILD_DATE);
  if (!/^[0-9a-f]{7,40}$/.test(commit) || !built) throw new Error('The published image has no build details');
  return { commit: commit.slice(0, 7), builtAt: new Date(built).toISOString() };
}

/** Look now. Never throws; a failed look keeps what the last good one found. */
export function checkForUpdate() {
  if (!enabled()) return Promise.resolve(updateStatus());
  running ||= (async () => {
    try { latest = await readLatest(); checkedAt = Date.now(); error = null; }
    catch (e) {
      error = e.name === 'TimeoutError' || e.message === 'fetch failed' ? 'Could not reach the image registry'
        : e instanceof TypeError || e instanceof SyntaxError ? 'Unexpected answer from the image registry' : e.message;
      console.warn('[update] check failed:', error);
    } finally { running = null; }
    return updateStatus();
  })();
  return running;
}

export function updateStatus() {
  const available = !!latest && enabled() && Date.parse(latest.builtAt) > Date.parse(config.builtAt);
  return {
    enabled: enabled(),
    reason: config.updateCheck ? (enabled() ? null : 'source') : 'off',
    available,
    // The weekly rebuild has the same code on newer system packages.
    rebuild: available && latest.commit === config.commit,
    current: { commit: config.commit, builtAt: config.builtAt },
    latest,
    checkedAt,
    error,
    changesUrl: available && latest.commit !== config.commit && config.updateRepo
      ? `https://github.com/${config.updateRepo}/compare/${config.commit}...${latest.commit}` : null,
  };
}

export function startUpdateChecks() {
  if (!enabled()) return;
  setTimeout(checkForUpdate, config.updateFirstDelayMs).unref();
  setInterval(checkForUpdate, 12 * HOUR).unref();
}
