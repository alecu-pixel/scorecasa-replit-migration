import { Card } from '@/components/ui/card';
import { Activity } from 'lucide-react';
import type { PropertyAnalysisResult } from '@shared/schema';

type ZipMarketIndex = NonNullable<PropertyAnalysisResult['zipMarketIndex']>;

interface LocalMarketDisplayProps {
  data: ZipMarketIndex;
  zipCode?: string;
}

const monthLabel = (iso: string | null | undefined) => {
  if (!iso) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
};

function heatColor(index: number | null) {
  if (index === null) return 'text-white';
  if (index >= 56) return 'text-red-400';
  if (index >= 44) return 'text-yellow-400';
  return 'text-green-400';
}

export default function LocalMarketDisplay({ data, zipCode }: LocalMarketDisplayProps) {
  const metro = data.metro ?? null;
  const hasForecast = data.forecast12mPct !== null && data.forecast12mPct !== undefined;
  if (!metro && !hasForecast) return null;

  const asOf = monthLabel(metro?.asOf ?? data.forecastAsOf);
  const forecast = data.forecast12mPct ?? 0;

  return (
    <Card className="p-6 glass-card border-gray-700/50" data-testid="card-local-market">
      <div className="flex items-center gap-3 mb-6">
        <div className="p-2 rounded-lg bg-cyan-500/10 border border-cyan-500/20">
          <Activity className="w-5 h-5 text-cyan-400 icon-glow" />
        </div>
        <div>
          <h3 className="text-lg font-semibold text-white">Market Conditions</h3>
          <p className="text-sm text-gray-400">
            {metro ? `${metro.name} metro area` : `ZIP ${zipCode ?? ''}`}
          </p>
        </div>
      </div>

      <div className="space-y-4">
        {metro?.heatLabel && (
          <div>
            <p className="text-sm text-gray-400 mb-1">Market type</p>
            <p className={`text-xl font-bold ${heatColor(metro.heatIndex)}`}>{metro.heatLabel}</p>
            <p className="text-xs text-gray-500 mt-1">
              Zillow Market Heat Index {metro.heatIndex} (about 50 is balanced; lower favours buyers, higher favours sellers)
            </p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-4">
          {hasForecast && (
            <div>
              <p className="text-sm text-gray-400 mb-1">Home value forecast (12 mo, ZIP {zipCode})</p>
              <p className={`text-xl font-bold font-mono ${forecast > 0 ? 'text-green-400' : forecast < 0 ? 'text-red-400' : 'text-white'}`}>
                {forecast > 0 ? '+' : ''}{forecast.toFixed(1)}%
              </p>
            </div>
          )}
          {metro?.medianDaysToPending != null && (
            <div>
              <p className="text-sm text-gray-400 mb-1">Typical days to go under contract</p>
              <p className="text-xl font-bold font-mono text-white">{metro.medianDaysToPending}</p>
            </div>
          )}
          {metro?.saleToListRatio != null && (
            <div>
              <p className="text-sm text-gray-400 mb-1">Sale price vs list price</p>
              <p className="text-xl font-bold font-mono text-white">{(metro.saleToListRatio * 100).toFixed(1)}%</p>
            </div>
          )}
          {metro?.priceCutShare != null && (
            <div>
              <p className="text-sm text-gray-400 mb-1">Listings with a price cut</p>
              <p className="text-xl font-bold font-mono text-white">{Math.round(metro.priceCutShare * 100)}%</p>
            </div>
          )}
          {metro?.homesForSale != null && (
            <div>
              <p className="text-sm text-gray-400 mb-1">Homes for sale (metro)</p>
              <p className="text-xl font-bold font-mono text-white">{metro.homesForSale.toLocaleString()}</p>
            </div>
          )}
        </div>
      </div>

      <p className="text-xs text-gray-500 mt-6 pt-4 border-t border-gray-700/50">
        Source:{' '}
        <a href="https://www.zillow.com/research/data/" target="_blank" rel="noopener noreferrer" className="underline hover:text-gray-300">
          Zillow Research
        </a>
        {asOf ? `, ${asOf}` : ''}. Forecast is Zillow's estimate, not a guarantee.
      </p>
    </Card>
  );
}
