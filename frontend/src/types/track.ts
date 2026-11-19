// types/track.ts
export interface TrackFeatureProperties {
  track_name?: string;
  description?: string;
  checkpoint_id?: string;
  name?: string;
}

export interface TrackFeature {
  type: 'Feature';
  properties: TrackFeatureProperties;
  geometry: {
    type: 'LineString' | 'Point';
    coordinates: number[] | number[][];
  };
}

export interface TrackGeoJSON {
  type: 'FeatureCollection';
  features: TrackFeature[];
}