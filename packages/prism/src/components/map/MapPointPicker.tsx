'use client';

import { useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { Marker } from 'react-map-gl/maplibre';
import type { MapRef } from 'react-map-gl/maplibre';
import type { Map as MapEngine, MapMouseEvent, MapTouchEvent, Marker as MapMarker } from 'maplibre-gl';
import { Stack, Paper, Typography, CircularProgress, Box, Button, Alert } from '@mui/material';
import { Map } from './Map.js';
import type { MapProps, MapViewport } from './Map.js';
import { isMapPoint, normalizeMapPoint, mapCameraLatitude } from './coordinates.js';
import type { MapPointPickerValue } from './coordinates.js';
export type { MapPointPickerValue } from './coordinates.js';

type Pixel = { x: number; y: number };

function checkSurface(map: MapEngine) {
  const projection = map.getProjection()?.type ?? 'mercator';
  return projection === 'globe' || projection === 'vertical-perspective' || typeof projection !== 'string';
}

function onSurface(map: MapEngine, pixel: Pixel | undefined, location: MapPointPickerValue): boolean {
  if (!location || !normalizeMapPoint(location.lng, location.lat)) return false;
  if (!checkSurface(map)) return true;
  if (!pixel || !Number.isFinite(pixel.x) || !Number.isFinite(pixel.y)) return false;
  // Some supplied engines have a public surface predicate. In MapLibre 6
  // the ray test is internal and unproject snaps sky pixels to the horizon.
  if ('isPointOnSurface' in map && typeof map.isPointOnSurface === 'function')
    return map.isPointOnSurface([pixel.x, pixel.y]) === true;
  // Compare in CSS pixels before longitude wrapping. Ocean and empty layers
  // are valid hits, so a rendered-feature query would lose real selections.
  const projected = map.project(location);
  // MapLibre and the marker both keep fractional pixels. Allow numerical
  // round-off without accepting a half-pixel band of sky along the horizon.
  return Math.hypot(projected.x - pixel.x, projected.y - pixel.y) <= 0.01;
}

type Drag = { marker: MapMarker; dx: number; dy: number; anchor?: Pixel; released?: boolean };

// Marker.dragend carries only the already-unprojected location. Retain the
// last requested anchor, including the original grab offset, independently.
function useMarkerDrag(map: MapRef | null, enabled: boolean) {
  const marker = useRef<MapMarker>(null);
  const drag = useRef<Drag | null>(null);
  useEffect(() => {
    if (!enabled || !map) return undefined;
    const engine = map.getMap();
    function start(event: MapMouseEvent | MapTouchEvent) {
      drag.current = null;
      const pin = marker.current;
      if (!pin || !pin.getElement().contains(event.originalEvent.target as Node) || !checkSurface(engine)) return;
      const point = engine.project(pin.getLngLat());
      drag.current = { marker: pin, dx: point.x - event.point.x, dy: point.y - event.point.y };
    }
    function move({ point }: MapMouseEvent | MapTouchEvent) {
      const active = drag.current;
      if (active) active.anchor = { x: point.x + active.dx, y: point.y + active.dy };
    }
    function end(event: MapMouseEvent | MapTouchEvent) {
      if (drag.current) drag.current.released = onSurface(engine, event.point, event.lngLat);
    }
    function cancel() {
      drag.current = null;
    }
    // Marker adds its drag listeners at pointer down, after these listeners.
    const subscriptions = [
      engine.on('mousedown', start),
      engine.on('touchstart', start),
      engine.on('mousemove', move),
      engine.on('touchmove', move),
      engine.on('mouseup', end),
      engine.on('touchend', end),
      engine.on('touchcancel', cancel),
    ];
    return () => {
      cancel();
      for (const subscription of subscriptions) subscription.unsubscribe();
    };
  }, [map, enabled]);
  return { marker, drag };
}

export interface MapPointPickerLabels {
  placeholder: string;
  coordinates: string;
  place: string;
  loading: string;
  unknown: string;
  chooseCenter: string;
  clear: string;
  marker: string;
}
const defaults: MapPointPickerLabels = {
  placeholder: 'Choose a point on the map, or move the map and select its centre.',
  coordinates: 'Coordinates',
  place: 'Place',
  loading: 'Finding place…',
  unknown: 'No place name for this point',
  chooseCenter: 'Select map centre',
  clear: 'Clear selection',
  marker: 'Selected point',
};
export interface MapPointPickerProps {
  value: MapPointPickerValue | null;
  onChange: (next: MapPointPickerValue) => void;
  onClear?: () => void;
  initialViewport?: Partial<MapViewport>;
  /** Minimum zoom when receiving a newly selected point. */
  selectionZoom?: number;
  styleUrl?: MapProps['styleUrl'];
  height?: number;
  geocodeResult?: ReactNode;
  geocodeLoading?: boolean;
  geocodeError?: ReactNode;
  placeholder?: string;
  labels?: Partial<MapPointPickerLabels>;
  readOnly?: boolean;
  showDetails?: boolean;
  /** MapLibre sources, overlays and interaction configuration are reusable. */
  mapProps?: Omit<MapProps, 'viewport' | 'onViewportChange' | 'onClick' | 'styleUrl' | 'initialViewport'>;
}
export function MapPointPicker({
  value,
  onChange,
  onClear,
  initialViewport,
  selectionZoom = 10,
  styleUrl,
  height = 480,
  geocodeResult,
  geocodeLoading = false,
  geocodeError,
  placeholder,
  labels,
  readOnly = false,
  showDetails = true,
  mapProps,
}: MapPointPickerProps) {
  const copy = { ...defaults, ...labels, ...(placeholder ? { placeholder } : {}) };
  const valid = value && isMapPoint(value) ? value : null;
  const [camera, setCamera] = useState<MapViewport>(() => ({
    longitude: valid?.lng ?? 0,
    latitude: valid ? mapCameraLatitude(valid.lat) : 0,
    zoom: valid ? 10 : 1,
    ...initialViewport,
  }));
  const [loaded, setLoaded] = useState(false);
  const [map, setMap] = useState<MapRef | null>(null);
  const { marker, drag } = useMarkerDrag(map, !!valid && !readOnly);
  const longitude = valid?.lng;
  const latitude = valid?.lat;
  useEffect(() => {
    if (longitude !== undefined && latitude !== undefined)
      setCamera((old) => ({
        ...old,
        longitude,
        latitude: mapCameraLatitude(latitude),
        zoom: Math.max(old.zoom, selectionZoom),
      }));
  }, [longitude, latitude, selectionZoom]);
  function choose(lng: number, lat: number) {
    const point = normalizeMapPoint(lng, lat);
    if (point && !readOnly) onChange(point);
  }
  return (
    <Stack sx={{ gap: 2, width: '100%' }}>
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: showDetails ? { xs: '1fr', md: 'minmax(0,1fr) 280px' } : '1fr',
          gap: 2,
        }}
      >
        <Map
          {...mapProps}
          ref={setMap}
          styleUrl={styleUrl}
          viewport={camera}
          onViewportChange={setCamera}
          cursor={readOnly ? 'grab' : 'crosshair'}
          onClick={(event) => {
            if (onSurface(event.target, event.point, event.lngLat)) choose(event.lngLat.lng, event.lngLat.lat);
          }}
          onLoad={(event) => {
            setLoaded(true);
            mapProps?.onLoad?.(event);
          }}
          style={{ ...mapProps?.style, height }}
        >
          {mapProps?.children}
          {valid && (
            <Marker
              ref={marker}
              longitude={valid.lng}
              latitude={valid.lat}
              anchor="center"
              subpixelPositioning
              draggable={!readOnly}
              onDragEnd={({ target, lngLat }) => {
                const active = drag.current;
                drag.current = null;
                const engine = map?.getMap();
                const pixel = active?.marker === target && active.released ? active.anchor : undefined;
                if (!engine || readOnly || !onSurface(engine, pixel, lngLat)) {
                  target.setLngLat(valid);
                  return;
                }
                choose(lngLat.lng, lngLat.lat);
              }}
            >
              <Box
                role="img"
                aria-label={copy.marker}
                sx={{
                  width: 22,
                  height: 22,
                  borderRadius: '50%',
                  bgcolor: 'primary.main',
                  border: '3px solid',
                  borderColor: 'background.paper',
                  boxShadow: 2,
                }}
              />
            </Marker>
          )}
        </Map>
        {showDetails && (
          <Paper variant="outlined" sx={{ p: 2, minWidth: 0 }}>
            {valid ? (
              <Stack sx={{ gap: 1.5 }}>
                <Typography variant="caption" color="text.secondary">
                  {copy.coordinates}
                </Typography>
                <Typography variant="body2" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                  {valid.lat.toFixed(5)}, {valid.lng.toFixed(5)}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {copy.place}
                </Typography>
                {geocodeLoading ? (
                  <Stack direction="row" sx={{ gap: 1, alignItems: 'center' }} role="status">
                    <CircularProgress size={16} />
                    <Typography variant="body2">{copy.loading}</Typography>
                  </Stack>
                ) : geocodeError ? (
                  <Alert severity="warning">{geocodeError}</Alert>
                ) : (
                  <Box sx={{ overflowWrap: 'anywhere' }}>
                    {geocodeResult ?? (
                      <Typography variant="body2" color="text.secondary">
                        {copy.unknown}
                      </Typography>
                    )}
                  </Box>
                )}
              </Stack>
            ) : (
              <Typography variant="body2" color="text.secondary">
                {copy.placeholder}
              </Typography>
            )}
          </Paper>
        )}
      </Box>
      {!readOnly && (
        <Stack direction="row" sx={{ gap: 1, flexWrap: 'wrap' }}>
          <Button type="button" disabled={!loaded} onClick={() => choose(camera.longitude, camera.latitude)}>
            {copy.chooseCenter}
          </Button>
          {onClear && (
            <Button type="button" disabled={!value} onClick={onClear}>
              {copy.clear}
            </Button>
          )}
        </Stack>
      )}
    </Stack>
  );
}
