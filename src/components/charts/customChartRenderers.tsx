import React from 'react';
import { FunctionPlot, type FunctionPlotConfig } from './FunctionPlot';
import {
  HeatmapChart, type HeatmapConfig,
  BoxPlotChart, type BoxPlotConfig,
  CandlestickChart, type CandlestickConfig,
} from './SimpleCharts';
import { GeometryCanvas, type GeometryConfig } from './GeometryCanvas';
import type { ChartConfig, ChartType } from './chartData';

export const CUSTOM_RENDERERS: Partial<Record<ChartType, (config: ChartConfig) => React.ReactNode>> = {
  function: (config) => <div className="pt-2"><FunctionPlot config={config as unknown as FunctionPlotConfig} /></div>,
  geometry: (config) => <div className="p-3"><GeometryCanvas config={config as unknown as GeometryConfig} /></div>,
  heatmap: (config) => <div className="p-3"><HeatmapChart config={config as unknown as HeatmapConfig} /></div>,
  boxplot: (config) => <div className="p-3"><BoxPlotChart config={config as unknown as BoxPlotConfig} /></div>,
  candlestick: (config) => <div className="p-3"><CandlestickChart config={config as unknown as CandlestickConfig} /></div>,
};
