import { createRoot } from 'react-dom/client';
import * as mapLib from 'maplibre-gl';
import { MapPointPicker } from '../../src/components/map/MapPointPicker.js';
import { placeMapLabelsOnMap } from '../../src/components/map/label-placement.js';

createRoot(document.getElementById('root')!).render(
  <MapPointPicker
    value={{ lng: 0, lat: 15 }}
    selectionZoom={0.84132}
    onChange={() => {
      document.body.dataset.changes = String(Number(document.body.dataset.changes ?? 0) + 1);
    }}
    initialViewport={{ longitude: 0, latitude: 15, zoom: 0.84132 }}
    height={340}
    styleUrl={{ version: 8, projection: { type: 'globe' }, sources: {}, layers: [] }}
    showDetails={false}
    mapProps={{
      mapLib,
      workerUrl: '/worker.mjs',
      showScale: false,
      showAttribution: false,
      onLoad: ({ target: map }) => {
        const width = map.getCanvas().clientWidth;
        const layout = placeMapLabelsOnMap(
          [
            {
              id: 'place',
              placements: [
                { anchor: 'edge', bounds: { left: 0, top: 24, right: 90, bottom: 44 } },
                { anchor: 'control', bounds: { left: width - 90, top: 24, right: width - 14, bottom: 44 } },
                { anchor: 'free', bounds: { left: 100, top: 24, right: 190, bottom: 44 } },
              ],
            },
          ],
          map,
          { edgePadding: 8 }
        );
        document.body.dataset.anchor = layout.hitTest(150, 30)?.anchor ?? 'absent';
        document.body.dataset.projection = String(map.getProjection()?.type);
      },
    }}
  />
);
