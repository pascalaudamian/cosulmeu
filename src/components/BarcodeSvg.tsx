import React, { useMemo } from 'react';
import type { LoyaltyBarcodeFormat } from '../types.js';
import { encodeBarcode } from '../utils/barcodeGenerator.js';

interface BarcodeSvgProps {
  value: string;
  format?: LoyaltyBarcodeFormat | 'AUTO';
  height?: number;
  showText?: boolean;
  largeText?: boolean;
  className?: string;
}

export const BarcodeSvg: React.FC<BarcodeSvgProps> = ({
  value,
  format = 'AUTO',
  height = 76,
  showText = true,
  largeText = false,
  className = ''
}) => {
  const { encoded, validation } = useMemo(() => encodeBarcode(value, format), [value, format]);

  if (!encoded) {
    return (
      <div
        className={`rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 p-4 text-center text-xs text-slate-600 dark:text-slate-400 ${className}`}
      >
        {validation.error || 'Introdu un cod de bare valid pentru previzualizare.'}
      </div>
    );
  }

  const barHeight = encoded.format === 'EAN13' || encoded.format === 'EAN8' ? height - 10 : height;
  const tallHeight = height;

  return (
    <div
      className={`bg-white text-slate-950 rounded-2xl border border-slate-200 px-3 py-3 sm:px-4 sm:py-3.5 flex flex-col items-center justify-center select-all shadow-2xs ${className}`}
    >
      <svg
        role="img"
        aria-label={`Cod de bare ${encoded.format}: ${encoded.normalizedValue}`}
        viewBox={`0 0 ${encoded.totalWidthModules} ${height}`}
        preserveAspectRatio="none"
        className="w-full max-w-full"
        style={{ height: `${height}px` }}
        shapeRendering="crispEdges"
      >
        <rect x={0} y={0} width={encoded.totalWidthModules} height={height} fill="#FFFFFF" />
        {encoded.bars.map((bar, idx) => (
          <rect
            key={idx}
            x={bar.x}
            y={0}
            width={bar.width}
            height={bar.tall ? tallHeight : barHeight}
            fill="#000000"
          />
        ))}
      </svg>
      {showText && (
        <div
          className={`mt-2 font-mono tabular-nums tracking-[0.14em] text-slate-950 font-bold text-center break-all ${
            largeText ? 'text-lg sm:text-xl' : 'text-xs sm:text-sm'
          }`}
        >
          {encoded.displayText}
        </div>
      )}
    </div>
  );
};
