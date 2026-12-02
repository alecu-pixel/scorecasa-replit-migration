import { db } from '../../db';
import { irsMigrationData, dataPipelineStatus } from '@shared/schema';
import { eq, desc } from 'drizzle-orm';
import { parse } from 'csv-parse/sync';
import type { IRSNetMigrationData } from '@shared/schema';

// IRS county-to-county migration data: moves between filing years 2023 and 2024 (latest published).
// Columns: y2_statefips, y2_countyfips, y1_statefips, y1_countyfips, ..., n1 (returns), n2 (people), agi
const IRS_INFLOW_URL = 'https://www.irs.gov/pub/irs-soi/countyinflow2324.csv';
const IRS_OUTFLOW_URL = 'https://www.irs.gov/pub/irs-soi/countyoutflow2324.csv';
const TAX_YEAR = 2024;

const STATE_CODE_TO_ABBR: Record<string, string> = {
  '01': 'AL', '02': 'AK', '04': 'AZ', '05': 'AR', '06': 'CA',
  '08': 'CO', '09': 'CT', '10': 'DE', '11': 'DC', '12': 'FL',
  '13': 'GA', '15': 'HI', '16': 'ID', '17': 'IL', '18': 'IN',
  '19': 'IA', '20': 'KS', '21': 'KY', '22': 'LA', '23': 'ME',
  '24': 'MD', '25': 'MA', '26': 'MI', '27': 'MN', '28': 'MS',
  '29': 'MO', '30': 'MT', '31': 'NE', '32': 'NV', '33': 'NH',
  '34': 'NJ', '35': 'NM', '36': 'NY', '37': 'NC', '38': 'ND',
  '39': 'OH', '40': 'OK', '41': 'OR', '42': 'PA', '44': 'RI',
  '45': 'SC', '46': 'SD', '47': 'TN', '48': 'TX', '49': 'UT',
  '50': 'VT', '51': 'VA', '53': 'WA', '54': 'WV', '55': 'WI',
  '56': 'WY',
};

async function updatePipelineStatus(
  dataSource: string,
  recordCount: number,
  status: string,
  errorMessage?: string
): Promise<void> {
  await db
    .insert(dataPipelineStatus)
    .values({
      dataSource,
      lastDownloadAt: new Date(),
      lastSuccessAt: status === 'success' ? new Date() : undefined,
      recordCount,
      status,
      errorMessage: errorMessage || null,
    })
    .onConflictDoUpdate({
      target: dataPipelineStatus.dataSource,
      set: {
        lastDownloadAt: new Date(),
        lastSuccessAt: status === 'success' ? new Date() : undefined,
        recordCount,
        status,
        errorMessage: errorMessage || null,
        updatedAt: new Date(),
      },
    });
}

async function fetchCSV(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'ScoreCasa/1.0 (Real Estate Analysis Platform)' },
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) {
      console.error(`[IRS Migration] HTTP ${response.status} for ${url}`);
      return null;
    }
    return response.text();
  } catch (error: any) {
    console.error(`[IRS Migration] Failed to fetch ${url}: ${error.message}`);
    return null;
  }
}

export async function downloadIrsMigrationData(): Promise<{ success: boolean; recordCount: number; message: string }> {
  try {
    console.log('[IRS Migration Pipeline] Starting county migration data download...');

    const [inflowCsv, outflowCsv] = await Promise.all([
      fetchCSV(IRS_INFLOW_URL),
      fetchCSV(IRS_OUTFLOW_URL),
    ]);

    if (!inflowCsv && !outflowCsv) {
      await updatePipelineStatus('irs_migration_data', 0, 'error', 'Both IRS migration files unavailable');
      return { success: false, recordCount: 0, message: 'IRS migration files unavailable' };
    }

    // County inflow aggregation: { fips: { inflow, agi } }
    const inflowMap = new Map<string, { count: number; agi: number; name: string; state: string }>();
    const outflowMap = new Map<string, { count: number; agi: number; name: string; state: string }>();

    const nonMigrants = new Map<string, number>();

    // Each county has a summary row "Total Migration-US and Foreign" (other-side state code 96).
    // Only that row is used: summing every row double-counted the sub-totals and included the
    // "Non-migrants" row (everyone who did not move), which made inflows look like ~2M households.
    // Inflow file: the county is y2 (destination), the summary row has y1_statefips = 96.
    // Outflow file: the county is y1 (origin), the summary row has y2_statefips = 96.
    function parseRows(csvText: string, map: typeof inflowMap, isInflow: boolean) {
      const rows = parse(csvText, {
        columns: true,
        bom: true,
        skip_empty_lines: true,
        relax_column_count: true,
      });

      const self = isInflow ? 'y2' : 'y1';
      const other = isInflow ? 'y1' : 'y2';
      for (const row of rows as any[]) {
        // "Non-migrants" row (same county both years): kept to size the county
        if (isInflow && row.y1_statefips === row.y2_statefips && row.y1_countyfips === row.y2_countyfips) {
          const stay = parseInt(row.n1 || '0');
          if (Number.isFinite(stay) && stay > 0) nonMigrants.set(`${String(row.y2_statefips).padStart(2, '0')}${String(row.y2_countyfips).padStart(3, '0')}`, stay);
          continue;
        }
        if (String(row[`${other}_statefips`] || '').trim() !== '96') continue;
        const stateFips = String(row[`${self}_statefips`] || '').trim().padStart(2, '0');
        const countyFips = String(row[`${self}_countyfips`] || '').trim().padStart(3, '0');
        if (!stateFips || stateFips === '00' || countyFips === '000') continue;
        const n1 = parseInt(row.n1 || '0'); // number of returns (≈ households); -1 = suppressed
        if (!Number.isFinite(n1) || n1 < 0) continue;
        const agi = parseFloat(row.agi || '0') || 0;
        const rawName = String(row[`${other}_countyname`] || '');
        const countyName = rawName.replace(/\s*Total Migration.*$/i, '').trim();

        const fips = `${stateFips}${countyFips}`;
        map.set(fips, { count: n1, agi, name: countyName, state: STATE_CODE_TO_ABBR[stateFips] || stateFips });
      }
    }

    if (inflowCsv) parseRows(inflowCsv, inflowMap, true);
    if (outflowCsv) parseRows(outflowCsv, outflowMap, false);

    const allFips = new Set([...inflowMap.keys(), ...outflowMap.keys()]);
    const records: Array<{
      countyFips: string;
      stateFips: string;
      stateCode: string | null;
      countyName: string | null;
      taxYear: number;
      grossInflow: number;
      grossOutflow: number;
      netMigration: number;
      inflowAgi: number | null;
      outflowAgi: number | null;
      households: number | null;
    }> = [];

    for (const fips of allFips) {
      const inflow = inflowMap.get(fips);
      const outflow = outflowMap.get(fips);
      const stateFips = fips.substring(0, 2);
      const stateCode = STATE_CODE_TO_ABBR[stateFips] || null;
      const countyName = inflow?.name || outflow?.name || null;

      records.push({
        countyFips: fips,
        stateFips,
        stateCode,
        countyName,
        taxYear: TAX_YEAR,
        grossInflow: inflow?.count || 0,
        grossOutflow: outflow?.count || 0,
        netMigration: (inflow?.count || 0) - (outflow?.count || 0),
        inflowAgi: inflow?.agi || null,
        outflowAgi: outflow?.agi || null,
        // Households filing in the county in year 2 (stayed + moved in)
        households: nonMigrants.has(fips) ? nonMigrants.get(fips)! + (inflow?.count || 0) : null,
      });
    }

    if (records.length === 0) {
      await updatePipelineStatus('irs_migration_data', 0, 'error', 'No valid records parsed');
      return { success: false, recordCount: 0, message: 'No valid records parsed from IRS CSVs' };
    }

    // Replace existing data
    await db.delete(irsMigrationData);

    const batchSize = 500;
    for (let i = 0; i < records.length; i += batchSize) {
      await db.insert(irsMigrationData).values(records.slice(i, i + batchSize));
    }

    await updatePipelineStatus('irs_migration_data', records.length, 'success');
    console.log(`[IRS Migration Pipeline] Inserted ${records.length} county migration records`);
    return { success: true, recordCount: records.length, message: `Downloaded ${records.length} IRS migration records` };
  } catch (error: any) {
    console.error('[IRS Migration Pipeline] Error:', error.message);
    await updatePipelineStatus('irs_migration_data', 0, 'error', error.message);
    return { success: false, recordCount: 0, message: error.message };
  }
}

export async function queryIRSMigration(countyFips: string): Promise<IRSNetMigrationData | null> {
  try {
    if (!countyFips || countyFips.length < 4) return null;

    const rows = await db
      .select()
      .from(irsMigrationData)
      .where(eq(irsMigrationData.countyFips, countyFips))
      .orderBy(desc(irsMigrationData.taxYear))
      .limit(1);

    if (rows.length === 0) return null;

    const row = rows[0];
    const net = row.netMigration ?? 0;
    const inflow = row.grossInflow ?? 0;
    const outflow = row.grossOutflow ?? 0;

    let signal: IRSNetMigrationData['migrationSignal'] = 'neutral';
    let migrationLabel = 'Balanced Migration';

    // Judge by net migration as a share of the county's households, so a big county isn't
    // called "strong" for a change that is tiny relative to its size.
    const households = (row as any).households as number | null;
    const ratePct = households && households > 0 ? (net / households) * 100 : null;
    if (ratePct !== null) {
      if (ratePct >= 1) { signal = 'strong_inbound'; migrationLabel = 'Strong Inbound Migration'; }
      else if (ratePct >= 0.3) { signal = 'moderate_inbound'; migrationLabel = 'Moderate Inbound Migration'; }
      else if (ratePct <= -1) { signal = 'strong_outbound'; migrationLabel = 'Strong Outbound Migration'; }
      else if (ratePct <= -0.3) { signal = 'moderate_outbound'; migrationLabel = 'Moderate Outbound Migration'; }
    }

    const yearSpan = `${row.taxYear - 1}–${row.taxYear}`;
    const rateOnly = ratePct !== null ? `${ratePct > 0 ? '+' : ''}${ratePct.toFixed(1)}% of households` : '';
    const rateText = rateOnly ? ` (${rateOnly})` : '';
    const netText = `${net >= 0 ? '+' : '−'}${Math.abs(net).toLocaleString()}`;
    let insight = '';
    if (signal === 'strong_inbound') {
      insight = `Between ${yearSpan}, ${inflow.toLocaleString()} households moved into this county and ${outflow.toLocaleString()} moved out: net ${netText}${rateText}. Strong inbound migration tends to support housing demand.`;
    } else if (signal === 'moderate_inbound') {
      insight = `Between ${yearSpan}, net ${netText} households moved into this county${rateText}. Modest inbound migration supports housing demand.`;
    } else if (signal === 'strong_outbound') {
      insight = `Between ${yearSpan}, net ${netText} households left this county${rateText}. Sustained outflow can soften housing demand.`;
    } else if (signal === 'moderate_outbound') {
      insight = `Between ${yearSpan}, net ${netText} households left this county${rateText}. A modest outflow, not dramatic.`;
    } else {
      insight = `Between ${yearSpan}, ${inflow.toLocaleString()} households moved in and ${outflow.toLocaleString()} moved out (net ${netText}${rateOnly ? `, ${rateOnly}` : ''}): roughly balanced.`;
    }

    return {
      countyFips,
      countyName: row.countyName || `County ${countyFips}`,
      stateCode: row.stateCode || '',
      taxYear: row.taxYear,
      netMigration: net,
      grossInflow: inflow,
      grossOutflow: outflow,
      migrationSignal: signal,
      migrationLabel,
      insight,
      dataSource: `IRS Statistics of Income — county migration, filing years ${row.taxYear - 1}–${row.taxYear}`,
    };
  } catch (error: any) {
    console.error('[IRS Migration Query] Error:', error.message);
    return null;
  }
}
