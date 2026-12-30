import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import maplibregl, { type Map as LibreMap, type StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { MapLibreOverlay } from "@deck.gl/maplibre";
import { TldrawScrollAreaIndicator } from "../../DataSource/TldrawScrollAreaIndicator";
import { useTldrawScrollArea } from "../../DataSource/useTldrawScrollArea";
import { Scan } from "lucide-react";
import { geographicLayer, geographicMarks, type MapCell } from "./geographic-layers";
import { hexWindow, type HexWindow } from "./hex-grid";
import type { MapCamera } from "./map-camera";
import type { GroupColors, LegendHighlight } from "./appearance";
import type { ChartData } from "./chart-data";

import type { MapSurface, chartGeometry } from "./geometry";
import type { Mark } from "./ScatterMarks";
import land from "./natural-earth-land.json";
import DeckMap from "./DeckMap";
import DeckHexMap from "./DeckHexMap";

const streets = "https://tiles.openfreemap.org/styles/positron";
const offlineStyle: StyleSpecification = {
  version: 8,
  sources: {
    land: {
      type: "geojson",
      attribution: "Natural Earth",
      data: { type: "MultiPolygon", coordinates: land.coordinates },
    },
  },
  layers: [
    { id: "water", type: "background", paint: { "background-color": "#d9eaf3" } },
    { id: "land", type: "fill", source: "land", paint: { "fill-color": "#eef1ed", "fill-outline-color": "#a2b3b0" } },
  ],
};

type Props = {
  data: ChartData;
  colors: GroupColors;
  legendHighlight?: LegendHighlight;
  highlighted: ReadonlySet<Mark> | null;
  width: number;
  height: number;
  pixelRatio: number;
  fallbackGeometry: ReturnType<typeof chartGeometry>;
  interactive: boolean;
  initialCamera: MapCamera | null;
  pitch: number;
  coverage: number;
  heightScale: number;
  opacity: number;
  onSurface: (surface: MapSurface | "fallback" | null) => void;
  onWindow: (window: HexWindow) => void;
  onCamera: (camera: MapCamera, initialZoom: number) => void;
  onSelect: () => void;
};

function mapLatitude(latitude: number) {
  return Math.min(85.051129, Math.max(-85.051129, latitude));
}

function fit(map: LibreMap, data: ChartData, pitch: number) {
  const [west, east] = data.x.domain;
  const [south, north] = data.y.domain;
  const { clientHeight, clientWidth } = map.getContainer();
  const padding = Math.min(30, Math.floor(Math.min(clientHeight, clientWidth) / 5));
  map.fitBounds(
    [
      [west, mapLatitude(south)],
      [east, mapLatitude(north)],
    ],
    {
      padding,
      maxZoom: 17,
      duration: 0,
      bearing: 0,
      pitch,
    }
  );
}

export default function GeographicMap(props: Props) {
  const {
    data,
    highlighted,
    colors,
    legendHighlight,
    width,
    height,
    pitch,
    coverage,
    heightScale,
    opacity,
    interactive,
    onSurface,
    onWindow,
  } = props;
  const { ref: scrollAreaRef, indicator, isWheelEnabled } = useTldrawScrollArea({ requireScrollable: false });
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LibreMap | null>(null);
  const overlay = useRef<MapLibreOverlay | null>(null);
  const fitted = useRef(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const offlineRef = useRef(false);
  const [hover, setHover] = useState<{ x: number; y: number; text: string } | null>(null);
  const marks = useMemo(
    () => geographicMarks(data, coverage, colors, legendHighlight),
    [data, coverage, colors, legendHighlight]
  );
  const layer = useMemo(
    () => geographicLayer(data, marks, highlighted, heightScale, opacity),
    [data, marks, highlighted, heightScale, opacity]
  );

  const initialView = useEffectEvent((map: LibreMap) => {
    const camera = props.initialCamera;
    if (camera) {
      const { longitude, latitude, zoom, bearing, pitch } = camera;
      map.jumpTo({ center: [longitude, latitude], zoom, bearing, pitch });
    } else if (data.valid) fit(map, data, pitch);
    fitted.current = Boolean(camera || data.valid);
  });
  const save = useEffectEvent((map: LibreMap, initialZoom: number) => {
    const { lng: longitude, lat: latitude } = map.getCenter();
    props.onCamera(
      { longitude, latitude, zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() },
      initialZoom
    );
  });
  const select = useEffectEvent(() => props.onSelect());
  const tooltip = useEffectEvent((event: maplibregl.MapMouseEvent, deck: MapLibreOverlay) => {
    if (!interactive || event.originalEvent.buttons || event.target.isMoving()) return setHover(null);
    const { x, y } = event.point;
    const picked = deck.pickObject({ x, y });
    if (!picked?.object) return setHover(null);
    const cell = data.plan.mode !== "points";
    const mark: Mark = cell ? (picked.object as MapCell).mark : picked.object;
    if (!mark) return setHover(null);
    const text = cell
      ? `${mark.count.toLocaleString()} rows in ${data.plan.mode === "hexagons" ? "hexagon" : "bin"}`
      : `${data.x.field}: ${mark.xValue} · ${data.y.field}: ${mark.yValue}${mark.colorValue != null ? " · " + mark.colorValue : ""}`;
    setHover({ x, y, text });
  });

  useEffect(() => {
    const node = container.current;
    if (failed) {
      onSurface("fallback");
      return () => onSurface(null);
    }
    if (!node) return;
    let map: LibreMap;
    try {
      map = new maplibregl.Map({
        container: node,
        style: streets,
        renderWorldCopies: false,
        maxPitch: 65,
        attributionControl: { compact: true },
        canvasContextAttributes: { preserveDrawingBuffer: true, antialias: true },
      });
    } catch (error) {
      console.warn("Using the offline chart renderer.", error);
      setFailed(true);
      return;
    }
    let disposed = false;
    mapRef.current = map;
    initialView(map);
    const initialZoom = map.getZoom();
    let windowZoom = initialZoom;
    let lastWindow: HexWindow | null = null;
    function updateWindow() {
      const bounds = map.getBounds();
      const view = {
        west: bounds.getWest(),
        east: bounds.getEast(),
        south: bounds.getSouth(),
        north: bounds.getNorth(),
      };
      const zoom = map.getZoom();
      const next = hexWindow(view, zoom === windowZoom ? lastWindow : null);
      if (next === lastWindow) return;
      windowZoom = zoom;
      lastWindow = next;
      onWindow(next);
    }
    let deckReady = false;
    const deck = new MapLibreOverlay({
      interleaved: true,
      layers: [],
      onAfterRender: () => {
        deckReady = true;
      },
      onError(error) {
        if (disposed) return;
        console.warn("Using the offline chart renderer.", error);
        setFailed(true);
      },
    });
    try {
      map.addControl(deck);
      map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
      map.addControl(new maplibregl.ScaleControl({ maxWidth: 80 }), "bottom-left");
    } catch (error) {
      console.warn("Using the offline chart renderer.", error);
      map.remove();
      mapRef.current = null;
      setFailed(true);
      return;
    }
    overlay.current = deck;
    function publish() {
      if (disposed) return;
      onSurface({
        project: (point) => map.project([point.x, mapLatitude(point.y)]),
        unproject: (point) => {
          const { lng, lat } = map.unproject([point.x, point.y]);
          return { x: lng, y: lat };
        },
        capture: () => {
          if (disposed || !deckReady || !map.isStyleLoaded())
            throw new Error("Wait for the map to finish loading before exporting.");
          map.redraw();
          return {
            image: map.getCanvas().toDataURL(),
            attribution: offlineRef.current
              ? "Natural Earth"
              : "OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors",
          };
        },
      });
    }
    map.on("move", () => {
      setHover(null);
      publish();
    });
    map.on("resize", publish);
    map.on("moveend", () => {
      updateWindow();
      save(map, initialZoom);
    });
    map.on("error", (event) => {
      if (disposed || offlineRef.current || event.error.name === "AbortError") return;
      // A missing individual tile can occur at the edge of a tileset.
      if ("tile" in event && "status" in event.error && event.error.status === 404) return;
      console.warn("Street basemap unavailable. Using Natural Earth.", event.error);
      offlineRef.current = true;
      setOffline(true);
      map.setStyle(offlineStyle, { diff: false });
    });
    map.on("mousemove", (event) => {
      if (deckReady && map.isStyleLoaded()) tooltip(event, deck);
    });
    map.on("mouseout", () => setHover(null));
    // MapLibre handles wheel on a child of the scroll area. Cancel only its default
    // zoom while the hold is pending so the native wheel event still reaches tldraw.
    map.on("wheel", (event) => {
      if (!isWheelEnabled()) event.preventDefault();
    });
    // Let MapLibre consume its gestures before the surrounding canvas sees them.
    const isolate = (event: Event) => {
      if (event.type === "pointermove" && !(event as PointerEvent).buttons) return;
      if (
        event instanceof KeyboardEvent &&
        !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-"].includes(event.key)
      )
        return;
      if (event.type === "pointerdown") select();
      event.stopPropagation();
    };
    const events = [
      "pointerdown",
      "pointermove",
      "pointerup",
      "dblclick",
      "click",
      "touchstart",
      "touchmove",
      "touchend",
      "contextmenu",
      "keydown",
      "keyup",
    ];
    for (const name of events) node.addEventListener(name, isolate);
    updateWindow();
    publish();
    return () => {
      disposed = true;
      for (const name of events) node.removeEventListener(name, isolate);
      onSurface(null);
      overlay.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, [onSurface, onWindow, failed, isWheelEnabled]);

  useEffect(() => {
    overlay.current?.setProps({ layers: [layer] });
  }, [layer]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !data.valid || fitted.current) return;
    fitted.current = true;
    fit(map, data, pitch);
  }, [data, pitch]);
  useEffect(() => {
    const map = mapRef.current;
    if (map) {
      if (interactive) map.keyboard.enable();
      else map.keyboard.disable();
    }
  }, [interactive]);
  useEffect(() => {
    mapRef.current?.resize();
  }, [width, height]);
  useEffect(() => {
    const map = mapRef.current;
    if (map && Math.abs(map.getPitch() - pitch) > 0.01) map.setPitch(pitch);
  }, [pitch]);
  const retry = useCallback(() => {
    offlineRef.current = false;
    setOffline(false);
    mapRef.current?.setStyle(streets, { diff: false });
  }, []);
  if (failed) {
    const Marks = data.plan.mode === "hexagons" ? DeckHexMap : DeckMap;
    return (
      <>
        <Marks
          data={data}
          geometry={props.fallbackGeometry}
          highlighted={highlighted}
          colors={colors}
          legendHighlight={legendHighlight}
          width={width}
          height={height}
          pixelRatio={props.pixelRatio}
          hover={interactive && opacity > 0}
          coverage={coverage}
          heightScale={heightScale}
          opacity={opacity}
        />
        <span className="kavla-map__notice">Basic map · interactive renderer unavailable</span>
      </>
    );
  }
  return (
    <div
      ref={interactive ? scrollAreaRef : null}
      inert={!interactive}
      className={interactive ? "kavla-map" : "kavla-map kavla-map--drawing"}
    >
      {interactive && <TldrawScrollAreaIndicator indicator={indicator} action="Zoom" />}
      <div ref={container} className="kavla-map__surface" aria-label="Geographic map" />
      {interactive && (
        <button
          className="kavla-map__fit"
          type="button"
          aria-label="Fit map to data"
          title="Fit map to data"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (mapRef.current) fit(mapRef.current, data, pitch);
          }}
        >
          <Scan size={16} />
        </button>
      )}
      {offline && (
        <button className="kavla-map__notice" type="button" onPointerDown={(e) => e.stopPropagation()} onClick={retry}>
          Offline map · Retry streets
        </button>
      )}
      {interactive && opacity > 0 && hover && (
        <div
          className="kavla-map__hover"
          role="tooltip"
          style={{ left: Math.min(hover.x + 8, Math.max(4, width - 180)), top: Math.min(hover.y + 12, height - 38) }}
        >
          {hover.text}
        </div>
      )}
    </div>
  );
}
