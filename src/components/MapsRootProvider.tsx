import React from 'react';
import { APIProvider } from '@vis.gl/react-google-maps';

const MAPS_API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';

/**
 * Single root-level Google Maps APIProvider so all map views
 * (RiskMapPage, AdminHeatmapPanel, AmbulanceMapPanel) share one
 * script load with identical parameters and never trigger
 * "already been loaded with different parameters" warnings.
 */
export const MapsRootProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  if (!MAPS_API_KEY) {
    return <>{children}</>;
  }
  return (
    <APIProvider apiKey={MAPS_API_KEY} language="en" region="US">
      {children}
    </APIProvider>
  );
};
