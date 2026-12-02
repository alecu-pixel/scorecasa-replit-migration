// ZIP and metro market figures from Zillow Research's free public files (free for public use
// with clear attribution to Zillow):
//  - ZORI: typical asking rent per ZIP, ~10 MB
//  - ZHVI: typical home value per ZIP (mid tier), ~125 MB; also gives each ZIP's metro
//  - ZHVF: Zillow's home value forecast per ZIP, ~2 MB
//  - Metro files (each <1 MB): market heat index, homes for sale, days to pending,
//    share of listings with a price cut, sale-to-list ratio
// All are monthly. They are streamed once a week and only the latest value per region is kept,
// so memory use is small. Until loaded, lookups return null and callers fall back to Census.

const BASE = 'https://files.zillowstatic.com/research/public_csvs';
const FILES = {
  rent: `${BASE}/zori/Zip_zori_uc_sfrcondomfr_sm_month.csv`,
  value: `${BASE}/zhvi/Zip_zhvi_uc_sfrcondo_tier_0.33_0.67_sm_sa_month.csv`,
  forecast: `${BASE}/zhvf_growth/Zip_zhvf_growth_uc_sfrcondo_tier_0.33_0.67_sm_sa_month.csv`,
  heat: `${BASE}/market_temp_index/Metro_market_temp_index_uc_sfrcondo_month.csv`,
  inventory: `${BASE}/invt_fs/Metro_invt_fs_uc_sfrcondo_sm_month.csv`,
  daysToPending: `${BASE}/med_doz_pending/Metro_med_doz_pending_uc_sfrcondo_sm_month.csv`,
  priceCut: `${BASE}/perc_listings_price_cut/Metro_perc_listings_price_cut_uc_sfrcondo_sm_month.csv`,
  saleToList: `${BASE}/median_sale_to_list/Metro_median_sale_to_list_uc_sfrcondo_sm_month.csv`,
} as const;
type Kind = keyof typeof FILES;
const METRO_KINDS = ['heat', 'inventory', 'daysToPending', 'priceCut', 'saleToList'] as const;

const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
interface FileState { at: number; asOf: string | null; byKey: Map<string, number>; loading: Promise<void> | null }
const state = Object.fromEntries(
  (Object.keys(FILES) as Kind[]).map(k => [k, { at: 0, asOf: null, byKey: new Map(), loading: null }]),
) as unknown as Record<Kind, FileState>;
// ZIP -> Zillow metro name (e.g. "Houston, TX"), filled from the ZIP files
const zipMetro = new Map<string, string>();

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ',' && !quoted) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// ZIP files name the full metro ("Houston-The Woodlands-Sugar Land, TX");
// metro files use the short name ("Houston, TX").
function shortMetroName(full: string): string | null {
  const m = full.match(/^([^,]+),\s*([A-Z]{2})/);
  if (!m) return null;
  return `${m[1].split('-')[0].trim()}, ${m[2]}`;
}

async function load(kind: Kind): Promise<void> {
  const started = Date.now();
  const res = await fetch(FILES[kind], { signal: AbortSignal.timeout(180000) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

  const isZip = kind === 'rent' || kind === 'value' || kind === 'forecast';
  const isMoney = kind === 'rent' || kind === 'value';
  const byKey = new Map<string, number>();
  let header: string[] | null = null;
  let keyCol = -1;
  let metroCol = -1;
  let baseDateCol = -1;
  let firstDataCol = -1;
  let asOf: string | null = null;
  let buffer = '';
  const decoder = new TextDecoder();

  const handle = (line: string) => {
    if (!line) return;
    const cols = splitCsvLine(line);
    if (!header) {
      header = cols;
      keyCol = cols.indexOf('RegionName');
      metroCol = cols.indexOf('Metro');
      baseDateCol = cols.indexOf('BaseDate');
      // Forecast file: BaseDate then forecast horizons; others: one column per month
      firstDataCol = baseDateCol >= 0 ? baseDateCol + 1 : cols.findIndex(c => /^\d{4}-\d{2}-\d{2}$/.test(c));
      if (baseDateCol < 0) asOf = cols[cols.length - 1];
      return;
    }
    const key = isZip ? cols[keyCol]?.padStart(5, '0') : cols[keyCol];
    if (!key) return;
    if (baseDateCol >= 0 && !asOf) asOf = cols[baseDateCol] || null;
    if (isZip && metroCol >= 0 && cols[metroCol] && !zipMetro.has(key)) {
      const short = shortMetroName(cols[metroCol]);
      if (short) zipMetro.set(key, short);
    }
    // Latest non-empty value (for the forecast file: the longest horizon, 12 months)
    for (let i = cols.length - 1; i >= firstDataCol; i--) {
      if (cols[i] === '') continue;
      const v = parseFloat(cols[i]);
      if (!Number.isFinite(v) || (isMoney && v <= 0)) continue;
      byKey.set(key, isMoney ? Math.round(v) : v);
      break;
    }
  };

  const reader = (res.body as any).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, nl).replace(/\r$/, ''));
      buffer = buffer.slice(nl + 1);
    }
  }
  handle(buffer.replace(/\r$/, ''));

  state[kind].byKey = byKey;
  state[kind].asOf = asOf;
  state[kind].at = Date.now();
  console.log(`[ZillowZip] Loaded ${kind}: ${byKey.size} regions as of ${asOf} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

function ensure(kind: Kind): Promise<void> {
  const s = state[kind];
  if (s.loading) return s.loading;
  if (s.byKey.size && Date.now() - s.at < REFRESH_MS) return Promise.resolve();
  s.loading = load(kind)
    .catch(err => { console.warn(`[ZillowZip] ${kind} load failed:`, err.message); s.at = Date.now() - REFRESH_MS + 60 * 60 * 1000; })
    .finally(() => { s.loading = null; });
  return s.loading;
}

/** Start loading all files in the background (call at server start). */
export function warmZillowZipIndex(): void {
  // Small files first so they are ready while the big home value file streams
  for (const k of ['forecast', ...METRO_KINDS, 'rent', 'value'] as Kind[]) ensure(k);
}

export interface MetroMarket {
  name: string;
  /** Zillow Market Heat Index: about 50 = balanced, higher favours sellers, lower favours buyers */
  heatIndex: number | null;
  heatLabel: string | null;
  homesForSale: number | null;
  medianDaysToPending: number | null;
  /** 0–1 */
  priceCutShare: number | null;
  /** e.g. 0.98 = homes sell for 98% of the list price */
  saleToListRatio: number | null;
  asOf: string | null;
}

export interface ZipMarketIndex {
  typicalRent: number | null;
  typicalHomeValue: number | null;
  rentAsOf: string | null;
  valueAsOf: string | null;
  /** Zillow's forecast change in typical home value over the next 12 months, in percent */
  forecast12mPct?: number | null;
  forecastAsOf?: string | null;
  metro?: MetroMarket | null;
}

function heatLabel(v: number): string {
  if (v >= 70) return "Strong seller's market";
  if (v >= 56) return "Seller's market";
  if (v >= 44) return 'Balanced market';
  if (v >= 29) return "Buyer's market";
  return "Strong buyer's market";
}

function metroFor(zip: string): MetroMarket | null {
  const name = zipMetro.get(zip);
  if (!name) return null;
  const get = (k: typeof METRO_KINDS[number]) => state[k].byKey.get(name) ?? null;
  const heat = get('heat');
  const inventory = get('inventory');
  const days = get('daysToPending');
  const m: MetroMarket = {
    name,
    heatIndex: heat !== null ? Math.round(heat) : null,
    heatLabel: heat !== null ? heatLabel(heat) : null,
    homesForSale: inventory !== null ? Math.round(inventory) : null,
    medianDaysToPending: days !== null ? Math.round(days) : null,
    priceCutShare: get('priceCut'),
    saleToListRatio: get('saleToList'),
    asOf: state.heat.asOf ?? state.inventory.asOf,
  };
  const hasAny = m.heatIndex !== null || m.homesForSale !== null || m.medianDaysToPending !== null
    || m.priceCutShare !== null || m.saleToListRatio !== null;
  return hasAny ? m : null;
}

/** Latest Zillow ZIP figures. Waits at most `waitMs` for loads in progress. */
export async function getZillowZipIndex(zip: string, waitMs = 3000): Promise<ZipMarketIndex> {
  const pending = Promise.all((Object.keys(FILES) as Kind[]).map(ensure));
  await Promise.race([pending, new Promise(r => setTimeout(r, waitMs))]);
  const z = zip.padStart(5, '0');
  const f = state.forecast.byKey.get(z);
  return {
    typicalRent: state.rent.byKey.get(z) ?? null,
    typicalHomeValue: state.value.byKey.get(z) ?? null,
    rentAsOf: state.rent.asOf,
    valueAsOf: state.value.asOf,
    forecast12mPct: f !== undefined ? Math.round(f * 10) / 10 : null,
    forecastAsOf: state.forecast.asOf,
    metro: metroFor(z),
  };
}
