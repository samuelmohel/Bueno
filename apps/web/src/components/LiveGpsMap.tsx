'use client';

import { shouldPoll, onReturnToForeground } from '@/lib/polling';
import {
  GpsFix,
  ThrottleState,
  enqueue,
  nextBatch,
  readBuffer,
  removeConfirmed,
  shouldKeep,
  writeBuffer,
} from '@/lib/gpsBuffer';
import 'leaflet/dist/leaflet.css';
import React, { useState, useEffect, useRef, useMemo } from 'react';
import { StateEngine } from '@/lib/services/StateEngine';
import { BRAND } from '@/lib/theme';

export interface MonitoringOfficer {
  name: string;
  phone: string;
  badgeId: string;
  batteryLevel?: string;
  signalStrength?: string;
  deviceStatus?: 'ACTIVE_GPS' | 'OFFLINE' | 'PINGING';
  lastPingTime?: string;
}

/**
 * Terminal positions, for drawing the corridor.
 *
 * NEEDS A SURVEY. Several entries below are placeholders and one pair is
 * demonstrably wrong: Ewekoro and Papalanto carry identical coordinates
 * (6.8974, 3.2141), and they are different places roughly ten kilometres
 * apart. So does the Apapa group, to within a few metres. Any distance,
 * progress percentage or ETA computed between two terminals sharing a
 * position is meaningless, and a train "departing Ewekoro" is drawn at
 * Papalanto.
 *
 * These are deliberately left as they are rather than adjusted to plausible
 * values: a coordinate nobody surveyed is the same class of problem as a
 * driver name nobody entered, and guessing one would make the map look
 * correct while staying wrong. Someone with local knowledge, or a single GPS
 * reading taken standing at each siding, should replace them.
 *
 * scripts/verify-deployment.php reports terminals sharing a position.
 *
 * The gauge and the list of terminals that exist live in lib/corridor.ts,
 * which is mirrored on the server. This map is presentation only.
 */
export const STATION_COORDS: Record<string, { name: string; lat: number; lng: number; code: string }> = {
  // TODO(survey): same position as PAPA below. One of them is wrong.
  EWK:  { code: 'EWK',  name: 'Ewekoro Siding (EWK)',          lat: 6.8974, lng: 3.2141 },
  MNY:  { code: 'MNY',  name: 'Moniya Yard, Ibadan (MNY)',      lat: 7.4610, lng: 3.9470 },
  MONI: { code: 'MONI', name: 'Moniya Yard, Ibadan (MNY)',      lat: 7.4610, lng: 3.9470 },
  // TODO(survey): same position as EWK above. One of them is wrong.
  PAPA: { code: 'PAPA', name: 'Papalanto Terminal (PAPA)',      lat: 6.8974, lng: 3.2141 },
  APT:  { code: 'APT',  name: 'Apapa Maritime Port (APT)',      lat: 6.4550, lng: 3.3610 },
  APQ:  { code: 'APQ',  name: 'Apapa Port (APQ)',               lat: 6.4550, lng: 3.3610 },
  ENL:  { code: 'ENL',  name: 'ENL Terminal, Apapa (ENL)',      lat: 6.4560, lng: 3.3620 },
  APL:  { code: 'APL',  name: 'Apapa Local (APL)',              lat: 6.4580, lng: 3.3630 },
  ITO:  { code: 'ITO',  name: 'Itori Rail Junction (ITO)',      lat: 6.9333, lng: 3.3833 },
  AB:   { code: 'AB',   name: 'Abeokuta Hub (AB)',              lat: 7.1557, lng: 3.3458 },
  AD:   { code: 'AD',   name: 'Omi Adio Station (AD)',          lat: 7.3500, lng: 3.8000 },
  ILR:  { code: 'ILR',  name: 'Ilorin Freight Hub (ILR)',       lat: 8.4966, lng: 4.5421 },
};

// HAVERSINE DISTANCE CALCULATION (Kilometers)
function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

// BEARING CALCULATION (Degrees 0 - 360)
function calculateBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos((lat2 * Math.PI) / 180);
  const x =
    Math.cos((lat1 * Math.PI) / 180) * Math.sin((lat2 * Math.PI) / 180) -
    Math.sin((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.cos(dLon);
  const brng = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return Math.round(brng);
}

// COMPASS CARDINAL
function getCardinalDirection(angle: number): string {
  const directions = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const index = Math.round(angle / 22.5) % 16;
  return directions[index];
}

export function LiveGpsMap({
  trip: propTrip,
  trips: propTrips,
  onSelectTrip,
  onArrivalUnload,
}: {
  trip?: any;
  trips?: any[];
  onSelectTrip?: (t: any) => void;
  onArrivalUnload?: (t: any) => void;
}) {
  const [localTrip, setLocalTrip] = useState<any>(propTrip);
  const [allTrips, setAllTrips] = useState<any[]>(propTrips || (() => StateEngine.getTrips()));

  useEffect(() => {
    if (propTrips && propTrips.length > 0) {
      setAllTrips(propTrips);
    } else {
      setAllTrips(StateEngine.getTrips());
    }
  }, [propTrips]);

  useEffect(() => {
    if (propTrip) {
      setLocalTrip(propTrip);
      return;
    }
    const all = propTrips || StateEngine.getTrips();
    const savedTripId = typeof window !== 'undefined' ? localStorage.getItem('bueno_active_gps_trip_id') : null;
    const active = (savedTripId ? all.find((t: any) => t.id === savedTripId || t.tripId === savedTripId) : null)
      || all.find((t: any) => t.status === 'IN_TRANSIT')
      || all.find((t: any) => t.status === 'LOADING')
      || all.find((t: any) => t.status === 'RETURNING_EMPTY')
      || all[0];
    setLocalTrip(active);
  }, [propTrip, propTrips]);

  const trip = localTrip;

  const handleTripChange = (selectedId: string) => {
    const chosen = allTrips.find((t: any) => t.id === selectedId || t.tripId === selectedId);
    if (chosen) {
      setLocalTrip(chosen);
      try {
        localStorage.setItem('bueno_active_gps_trip_id', chosen.id);
      } catch {}
      if (onSelectTrip) onSelectTrip(chosen);
    }
  };

  // Station Coordinates Resolution
  const originCode = (trip?.origin || 'EWK').toUpperCase();
  const destCode = (trip?.destination || 'MNY').toUpperCase();
  const originStation = STATION_COORDS[originCode] || STATION_COORDS.EWK;
  const destStation = STATION_COORDS[destCode] || STATION_COORDS.MNY;

  // Default coordinate initialization
  const initialLat = Number(trip?.curLat) || originStation.lat;
  const initialLng = Number(trip?.curLng) || originStation.lng;

  // Real GPS Telemetry State
  const [gpsDateFilter, setGpsDateFilter] = useState<'ALL' | 'TODAY' | 'YESTERDAY'>('TODAY');
  const [coords, setCoords] = useState<{ lat: number; lng: number }>({ lat: initialLat, lng: initialLng });
  const [speed, setSpeed] = useState<number>(Number(trip?.speed) || 0);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [bearing, setBearing] = useState<number>(() => calculateBearing(initialLat, initialLng, destStation.lat, destStation.lng));
  const [distanceKm, setDistanceKm] = useState<number>(() => calculateDistanceKm(initialLat, initialLng, destStation.lat, destStation.lng));
  const [progress, setProgress] = useState<number>(Number(trip?.progressPercent) || 0);
  const [battery, setBattery] = useState<number>(94);
  const [lastPing, setLastPing] = useState<string>(trip?.lastGpsPing || 'Just now');
  const [signal, setSignal] = useState<string>('Phone GPS Ready');
  const [isBroadcasting, setIsBroadcasting] = useState<boolean>(false);
  const [broadcastError, setBroadcastError] = useState<string | null>(null);
  /*
   * Fixes the SERVER has accepted, not fixes the phone has taken.
   *
   * The distinction is the whole point: an officer watching the map move
   * cannot otherwise tell whether the control room is receiving anything.
   */
  const [fixesSent, setFixesSent] = useState<number>(0);
  /** Fixes held on this handset that the server has not yet confirmed. */
  const [pendingFixes, setPendingFixes] = useState<number>(0);
  /** Whether the screen is being held awake for the duration of the run. */
  const [screenHeld, setScreenHeld] = useState<boolean>(false);
  const [mapMode, setMapMode] = useState<'MAP' | 'RADAR'>('MAP');
  const [showCallModal, setShowCallModal] = useState<boolean>(false);
  const [smsSent, setSmsSent] = useState<boolean>(false);

  // Synchronize telemetry and coordinates immediately whenever the active trip changes
  useEffect(() => {
    if (!trip) return;
    const oCode = (trip.origin || 'EWK').toUpperCase();
    const dCode = (trip.destination || 'MNY').toUpperCase();
    const oSt = STATION_COORDS[oCode] || STATION_COORDS.EWK;
    const dSt = STATION_COORDS[dCode] || STATION_COORDS.MNY;

    const isArrived = trip.status === 'ARRIVED' || (trip.status === 'COMPLETED' && Number(trip.progressPercent) >= 100);
    const isReturning = trip.status === 'RETURNING_EMPTY';

    let lat: number;
    let lng: number;
    if (isArrived) {
      lat = dSt.lat;
      lng = dSt.lng;
    } else if (trip.curLat && trip.curLng && trip.status === 'IN_TRANSIT') {
      lat = Number(trip.curLat);
      lng = Number(trip.curLng);
    } else {
      lat = oSt.lat;
      lng = oSt.lng;
    }

    const dist = isArrived ? 0 : calculateDistanceKm(lat, lng, dSt.lat, dSt.lng);
    const brg = calculateBearing(lat, lng, dSt.lat, dSt.lng);
    const totalDist = calculateDistanceKm(oSt.lat, oSt.lng, dSt.lat, dSt.lng) || 120;
    
    let pct: number;
    if (isArrived) {
      pct = 100;
    } else if (trip.progressPercent !== undefined && Number(trip.progressPercent) > 0) {
      pct = Number(trip.progressPercent);
    } else if (trip.status === 'IN_TRANSIT') {
      pct = 5;
    } else {
      pct = 0;
    }

    setCoords({ lat, lng });
    setSpeed(isArrived ? 0 : (Number(trip.speed) || (trip.status === 'IN_TRANSIT' ? 68 : 0)));
    setDistanceKm(dist);
    setBearing(brg);
    setProgress(pct);
    setLastPing(trip.lastGpsPing || 'Just now');
    setSignal(
      isArrived
        ? `Arrived at ${dSt.name}`
        : isReturning
        ? 'Repositioning Empty Locomotive'
        : trip.status === 'IN_TRANSIT'
        ? 'Corridor Transit Live GPS'
        : `At Origin Siding (${oSt.code})`
    );
  }, [trip?.id, trip?.origin, trip?.destination, trip?.status, trip?.curLat, trip?.curLng]);

  const watchIdRef = useRef<number | null>(null);

  /** Last fix actually kept, for the one-a-minute / moved-far-enough rule. */
  const throttleRef = useRef<ThrottleState>({ lastKeptAt: null, lastLat: null, lastLng: null });

  /** Guards against two flushes overlapping and sending the same fixes twice. */
  const flushingRef = useRef<boolean>(false);

  /**
   * Keeps the screen on while tracking.
   *
   * Browsers stop delivering position updates when the screen locks or the
   * officer switches apps, so on an eight-hour run to Moniya tracking used
   * to stop within a minute of the officer putting the phone in a pocket —
   * silently, with the trail simply ending. The lock is released the moment
   * tracking stops, and the browser drops it itself if the tab is hidden, so
   * it cannot be left holding a screen awake.
   */
  const wakeLockRef = useRef<any>(null);

  const mapContainerRef = useRef<HTMLDivElement>(null);
  const leafletMapRef = useRef<any>(null);
  const trainMarkerRef = useRef<any>(null);
  const routePolylineRef = useRef<any>(null);

  // Monitoring Officer Details
  const officer: MonitoringOfficer = {
    name: trip?.monitoringOfficerName || trip?.escortOfficerName || trip?.cargoOfficerName || 'Unassigned',
    phone: trip?.monitoringOfficerPhone || trip?.escortPhone || '',
    badgeId: trip?.escortBadgeId || 'NRC-ESC-2026',
    batteryLevel: `${battery}%`,
    signalStrength: signal,
    deviceStatus: isBroadcasting ? 'ACTIVE_GPS' : 'PINGING',
    lastPingTime: lastPing,
  };

  const tripId = trip?.id || trip?.tripId || '';
  const companyName = trip?.company || trip?.companyName || (allTrips.length === 0 ? 'No Active Corridor Dispatches' : 'Industrial Consignee Client');
  const locoId = trip?.locomotiveId || '';

  /**
   * Send what the handset is holding, oldest first.
   *
   * Nothing leaves the buffer until the server confirms it, and confirmation
   * is matched by identity rather than by count — fixes can be taken while a
   * request is in flight, and dropping "the first n" would discard positions
   * that were never sent.
   *
   * A failure is not an error state: it means no coverage, which is the
   * situation the buffer exists for. The officer is shown what is waiting,
   * not an alarm.
   */
  const flushBuffer = async (): Promise<void> => {
    if (flushingRef.current) return;

    const pending = readBuffer();
    if (pending.length === 0) {
      setPendingFixes(0);
      return;
    }

    flushingRef.current = true;
    try {
      const batch = nextBatch(pending);
      const { written, duplicates } = await StateEngine.postGpsBatch(batch);

      writeBuffer(removeConfirmed(readBuffer(), batch));
      const left = readBuffer().length;

      setPendingFixes(left);
      // Duplicates count as delivered: the server already held them, which
      // is what the officer needs to know.
      setFixesSent((n) => n + written + duplicates);
      setBroadcastError(null);

      // More than one request's worth was waiting; keep going.
      if (left > 0) {
        flushingRef.current = false;
        await flushBuffer();
        return;
      }
    } catch (err: any) {
      setPendingFixes(readBuffer().length);

      /*
       * Distinguish no coverage from a refusal.
       *
       * A network failure is expected on this corridor and the buffer is
       * handling it. A 4xx means something is actually wrong — the officer
       * is not on this train's route, say — and no amount of waiting will
       * fix it, so it has to be said plainly.
       */
      const status = Number(err?.status ?? 0);
      if (status >= 400) {
        setBroadcastError(
          `Positions refused: ${err?.message || 'the server rejected them'}. ` +
            'The control room is not seeing this train.'
        );
      }
    } finally {
      flushingRef.current = false;
    }
  };

  /** Ask the browser to keep the screen on. Not available everywhere. */
  const holdScreenAwake = async (): Promise<void> => {
    try {
      const nav: any = navigator;
      if (!nav?.wakeLock?.request) return;

      wakeLockRef.current = await nav.wakeLock.request('screen');
      setScreenHeld(true);

      // The browser drops the lock whenever the tab is hidden. Taking it
      // again on return is what makes it survive a glance at another app.
      wakeLockRef.current.addEventListener?.('release', () => setScreenHeld(false));
    } catch {
      // Refused or unsupported. Tracking still works; the officer is told
      // below to keep the screen on themselves.
      setScreenHeld(false);
    }
  };

  const releaseScreen = (): void => {
    try {
      wakeLockRef.current?.release?.();
    } catch {
      // Already gone.
    }
    wakeLockRef.current = null;
    setScreenHeld(false);
  };

  // Process and commit position updates
  const handlePositionUpdate = (pos: GeolocationPosition) => {
    const lat = pos.coords.latitude;
    const lng = pos.coords.longitude;
    const rawSpeed = pos.coords.speed;
    const spd = rawSpeed !== null && rawSpeed > 0 ? Math.round(rawSpeed * 3.6) : (speed > 0 ? speed : 48);
    const acc = Math.round(pos.coords.accuracy || 3);
    const timeNow = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    // Distance and bearing to actual destination
    const distToDest = calculateDistanceKm(lat, lng, destStation.lat, destStation.lng);
    const brg = calculateBearing(lat, lng, destStation.lat, destStation.lng);

    // Dynamic corridor progress percentage
    const totalCorridorDist = calculateDistanceKm(originStation.lat, originStation.lng, destStation.lat, destStation.lng) || 120;
    const rawProgress = Math.round(((totalCorridorDist - distToDest) / totalCorridorDist) * 100);
    const pct = distToDest < 0.5 ? 100 : Math.min(99, Math.max(5, rawProgress));

    setCoords({ lat, lng });
    setSpeed(spd);
    setAccuracy(acc);
    setDistanceKm(distToDest);
    setBearing(brg);
    setProgress(pct);
    setLastPing(timeNow);
    setSignal('Live Phone Satellite GPS (Locked)');

    /*
     * Decide whether this fix is worth keeping.
     *
     * The handset produces several a second. Reporting all of them was a
     * flat battery, a large mobile bill, and tens of thousands of rows
     * describing a journey that forty rows describe adequately — a freight
     * train at 60 km/h covers a kilometre a minute, which is finer than
     * anybody reads the map at. Kept: one a minute, or sooner if the train
     * has clearly moved.
     */
    const now = Date.now();
    if (!shouldKeep(throttleRef.current, lat, lng, now)) return;
    throttleRef.current = { lastKeptAt: now, lastLat: lat, lastLng: lng };

    if (!tripId) return;

    /*
     * Write to the handset first, then send.
     *
     * The corridor loses signal, and a fix that could not be sent used to be
     * simply lost — the trail then drew a straight line across the gap, as
     * though the train had gone somewhere it may not have gone. What is on
     * the phone is the record; the server copy is a sync of it.
     *
     * recordedAt is stamped HERE, when the fix was taken, not on the server
     * when it arrives. Without it a backlog flushed on reconnect lands
     * within a second of itself and the map shows the train standing still
     * for an hour and then crossing sixty kilometres instantly.
     */
    const fix: GpsFix = {
      tripId,
      lat,
      lng,
      speed: spd,
      heading: pos.coords.heading || brg,
      accuracy: acc,
      batteryLevel: battery,
      officerPhone: officer.phone || undefined,
      signalQuality: 'MOBILE_PHONE_GPS_LIVE',
      recordedAt: new Date(now).toISOString(),
    };

    writeBuffer(enqueue(readBuffer(), fix));
    setPendingFixes(readBuffer().length);
    void flushBuffer();

    // Update active trip in local state engine
    if (trip?.id) {
      StateEngine.updateTrip(trip.id, {
        curLat: lat,
        curLng: lng,
        speed: spd,
        lastGpsPing: timeNow,
        progressPercent: pct,
        status: 'IN_TRANSIT',
      });
    }
  };

  // Presentation Simulation Waypoints along the Rail Corridor
  const CORRIDOR_POINTS = useMemo(() => [
    { name: `${originStation.code} Terminal Siding`, lat: originStation.lat, lng: originStation.lng },
    { name: 'Papalanto Rail Crossing', lat: 6.9120, lng: 3.2650 },
    { name: 'Itori Double Track', lat: 6.9400, lng: 3.3750 },
    { name: 'Wasimi Halt Point', lat: 7.0300, lng: 3.3550 },
    { name: 'Abeokuta Central Station', lat: 7.1557, lng: 3.3458 },
    { name: 'Ilugun High Speed Siding', lat: 7.2450, lng: 3.5180 },
    { name: 'Omi Adio Yard Incline', lat: 7.3500, lng: 3.8000 },
    { name: 'Apata Rail Approach', lat: 7.3950, lng: 3.8650 },
    { name: `${destStation.code} Freight Yard`, lat: destStation.lat, lng: destStation.lng },
  ], [originStation, destStation]);

  const [isSimulating, setIsSimulating] = useState<boolean>(false);
  const simStepRef = useRef<number>(0);
  const simIntervalRef = useRef<any>(null);

  const startSimulation = () => {
    if (isBroadcasting) {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      setIsBroadcasting(false);
    }

    setIsSimulating(true);
    setSignal('Rail Corridor Simulation Active (Presentation Demo)');
    setBroadcastError(null);

    if (simIntervalRef.current) clearInterval(simIntervalRef.current);

    simIntervalRef.current = setInterval(() => {
      simStepRef.current += 1;
      const totalSteps = (CORRIDOR_POINTS.length - 1) * 8;
      const progressRatio = Math.min(1, simStepRef.current / totalSteps);

      const pointIndex = Math.min(
        CORRIDOR_POINTS.length - 2,
        Math.floor(progressRatio * (CORRIDOR_POINTS.length - 1))
      );
      const p1 = CORRIDOR_POINTS[pointIndex];
      const p2 = CORRIDOR_POINTS[pointIndex + 1];
      const subRatio = (progressRatio * (CORRIDOR_POINTS.length - 1)) - pointIndex;

      const curLat = p1.lat + (p2.lat - p1.lat) * subRatio;
      const curLng = p1.lng + (p2.lng - p1.lng) * subRatio;
      const liveSpeed = progressRatio >= 1 ? 0 : Math.round(58 + Math.sin(simStepRef.current) * 8);
      const dist = calculateDistanceKm(curLat, curLng, destStation.lat, destStation.lng);
      const brg = calculateBearing(curLat, curLng, destStation.lat, destStation.lng);
      const totalCorridorDist = calculateDistanceKm(originStation.lat, originStation.lng, destStation.lat, destStation.lng) || 120;
      const pct = Math.min(100, Math.max(5, Math.round(((totalCorridorDist - dist) / totalCorridorDist) * 100)));
      const timeNow = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

      setCoords({ lat: curLat, lng: curLng });
      setSpeed(liveSpeed);
      setDistanceKm(dist);
      setBearing(brg);
      setProgress(pct);
      setLastPing(timeNow);
      setAccuracy(3);

      /*
       * Nothing is written anywhere. This animates the map and only the map.
       *
       * It used to POST each simulated point to /api/gps.php tagged
       * SIMULATED_RAIL_CORRIDOR_TELEMETRY, and to write the real trip's
       * status — ending at COMPLETED when the animation reached the far end.
       * A presentation button would therefore have signed off a real
       * consignment as delivered, with a trail of invented positions behind
       * it to corroborate the delivery. It never actually happened only
       * because the unauthenticated POST was being rejected with a 401; the
       * moment that was fixed, the demo would have begun falsifying records.
       *
       * A demo that writes to the production telemetry log is not a demo.
       */

      if (progressRatio >= 1) {
        clearInterval(simIntervalRef.current);
        setIsSimulating(false);
        setSignal('Arrived at Moniya Yard (MNY)');
      }
    }, 1500);
  };

  const pauseSimulation = () => {
    if (simIntervalRef.current) clearInterval(simIntervalRef.current);
    setIsSimulating(false);
    setSignal('Simulation Paused');
  };

  const resetSimulation = () => {
    if (simIntervalRef.current) clearInterval(simIntervalRef.current);
    setIsSimulating(false);
    simStepRef.current = 0;
    const initialLat = originStation.lat;
    const initialLng = originStation.lng;
    const dist = calculateDistanceKm(initialLat, initialLng, destStation.lat, destStation.lng);
    setCoords({ lat: initialLat, lng: initialLng });
    setSpeed(0);
    setDistanceKm(dist);
    setBearing(calculateBearing(initialLat, initialLng, destStation.lat, destStation.lng));
    setProgress(5);
    setSignal('Reset to Origin Siding (EWK)');
  };

  // Toggle Continuous Phone GPS Broadcast
  const togglePhoneGpsBroadcast = () => {
    if (isSimulating) {
      pauseSimulation();
    }

    if (isBroadcasting) {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      releaseScreen();
      setIsBroadcasting(false);
      setSignal('Phone Broadcast Paused');
      // Anything still held is sent before stopping, rather than waiting for
      // the next run that may be days away.
      void flushBuffer();
      return;
    }

    if (typeof window === 'undefined' || !('geolocation' in navigator)) {
      setBroadcastError('Geolocation GPS is not supported by your browser or device. Use "Simulate Rail Movement" below for presentations.');
      return;
    }

    setIsBroadcasting(true);
    setBroadcastError(null);
    setSignal('Acquiring Satellite GPS Fix...');

    // Every fix after this one is throttled against the last kept; the run
    // starts fresh so the first is always reported.
    throttleRef.current = { lastKeptAt: null, lastLat: null, lastLng: null };
    void holdScreenAwake();
    void flushBuffer();

    // 1. Immediate single fix for instant UI feedback
    navigator.geolocation.getCurrentPosition(
      (pos) => handlePositionUpdate(pos),
      (err) => {
        setBroadcastError(`GPS Fix Notice: ${err.message}. Laptops without hardware GNSS chips or indoors should use the "Simulate Rail Transit" button for live presentations.`);
        setIsBroadcasting(false);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );

    // 2. Continuous real-time movement watcher
    const id = navigator.geolocation.watchPosition(
      (pos) => handlePositionUpdate(pos),
      (err) => {
        setBroadcastError(`Live GPS Notice: ${err.message}. Use "Simulate Rail Transit" for laptop presentations.`);
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
    );

    watchIdRef.current = id;
  };

  // Poll remote GPS updates (for Admin, CEO, and Client views watching the officer's device)
  useEffect(() => {
    const fetchLatestRemoteGps = async () => {
      if (isBroadcasting) return;

      // Also previously a bare fetch with no token. GET /api/gps.php requires
      // ops.gps_telemetry, so the control room's own map was polling a 401
      // every four seconds and falling back to the trip's last stored
      // position — which is why the map could look plausible while the
      // breadcrumb trail stayed empty.
      // Keyed on the trip, not the locomotive: the server's trail query
      // matches the tripId column, and the same locomotive runs many trips.
      if (!tripId) return;

      try {
        const { latest } = await StateEngine.getGpsTrail(tripId, 1);
        if (latest) {
          const l = latest;
          const rLat = Number(l.lat);
          const rLng = Number(l.lng);

          if (!isNaN(rLat) && !isNaN(rLng) && rLat !== 0) {
            setCoords({ lat: rLat, lng: rLng });
            const dist = calculateDistanceKm(rLat, rLng, destStation.lat, destStation.lng);
            setDistanceKm(dist);
            setBearing(calculateBearing(rLat, rLng, destStation.lat, destStation.lng));

            const totalDist = calculateDistanceKm(originStation.lat, originStation.lng, destStation.lat, destStation.lng) || 120;
            const pct = dist < 0.5 ? 100 : Math.min(99, Math.max(5, Math.round(((totalDist - dist) / totalDist) * 100)));
            setProgress(pct);

            if (l.speed) setSpeed(Number(l.speed));
            if (l.batteryLevel) setBattery(Number(l.batteryLevel));
            if (l.timestamp) setLastPing(l.timestamp);
            setSignal('Satellite Telemetry Streaming Live');
          }
        }
      } catch {}
    };

    fetchLatestRemoteGps();
    // 4s is the tightest poll in the application — worth suspending entirely
    // while nobody is looking at the map. See lib/polling.
    const interval = setInterval(() => {
      if (!shouldPoll()) return;
      fetchLatestRemoteGps();
    }, 4000);
    const stopForegroundWatch = onReturnToForeground(fetchLatestRemoteGps);
    return () => {
      clearInterval(interval);
      stopForegroundWatch();
    };
  }, [tripId, locoId, isBroadcasting, destStation, originStation]);

  /*
   * Drain the buffer the moment coverage returns.
   *
   * Without this the backlog waits for the next fix the handset happens to
   * keep — up to a minute at the throttled rate, and indefinitely if the
   * train has stopped, which is exactly when an officer is looking at the
   * screen wondering why nothing has gone.
   *
   * Taking the screen lock again on return matters as much: the browser
   * releases it whenever the tab is hidden, so without this one glance at
   * another app ends tracking for the rest of the run.
   */
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onBack = () => {
      void flushBuffer();
      if (isBroadcasting && wakeLockRef.current === null) void holdScreenAwake();
    };

    window.addEventListener('online', onBack);
    document.addEventListener('visibilitychange', onBack);
    const stopWatching = onReturnToForeground(onBack);

    setPendingFixes(readBuffer().length);

    return () => {
      window.removeEventListener('online', onBack);
      document.removeEventListener('visibilitychange', onBack);
      stopWatching();
    };
  }, [isBroadcasting]);

  // Clean up watcher on unmount
  useEffect(() => {
    return () => {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchIdRef.current);
      }
      if (simIntervalRef.current) {
        clearInterval(simIntervalRef.current);
      }
      releaseScreen();
    };
  }, []);

  // Initialize Interactive Leaflet Map for Real-Time Satellite Tracking
  useEffect(() => {
    if (mapMode !== 'MAP' || !mapContainerRef.current) return;
    let isMounted = true;

    import('leaflet').then((L) => {
      if (!isMounted || !mapContainerRef.current) return;

      delete (L.Icon.Default.prototype as any)._getIconUrl;
      L.Icon.Default.mergeOptions({
        iconUrl: '/vendor/leaflet/marker-icon.png',
        iconRetinaUrl: '/vendor/leaflet/marker-icon-2x.png',
        shadowUrl: '/vendor/leaflet/marker-shadow.png',
      });

      if (leafletMapRef.current) {
        leafletMapRef.current.remove();
        leafletMapRef.current = null;
      }

      if (mapContainerRef.current) {
        const trainPos: [number, number] = [coords.lat, coords.lng];
        const originPos: [number, number] = [originStation.lat, originStation.lng];
        const destPos: [number, number] = [destStation.lat, destStation.lng];

        const map = L.map(mapContainerRef.current, {
          zoomControl: false,
        }).setView(trainPos, 9);

        L.control.zoom({ position: 'bottomright' }).addTo(map);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
          attribution: '&copy; OpenStreetMap contributors',
          maxZoom: 18,
        }).addTo(map);

        // Rail corridor route polyline
        routePolylineRef.current = L.polyline([originPos, destPos], {
          color: BRAND.green,
          weight: 5,
          dashArray: '8, 8',
          opacity: 0.9,
        }).addTo(map);

        // Origin terminal marker
        L.marker(originPos)
          .addTo(map)
          .bindPopup(`<b>Origin Siding:</b><br/>${originStation.name}`);

        // Destination terminal marker
        L.marker(destPos)
          .addTo(map)
          .bindPopup(`<b>Destination Yard:</b><br/>${destStation.name}`);

        // Custom live train locomotive marker with pulse indicator
        const trainIcon = L.divIcon({
          html: `
            <div style="background:#0F172A; color:#FFFFFF; font-family:'JetBrains Mono', monospace; font-size:10px; font-weight:800; padding:5px 10px; border-radius:18px; border:2px solid ${BRAND.green}; box-shadow:0 6px 20px rgba(0,0,0,0.6); display:inline-flex; align-items:center; gap:6px; white-space:nowrap;">
              <span style="width:8px; height:8px; border-radius:50%; background:#10B981; display:inline-block;" class="animate-ping"></span>
              LOCO ${locoId}
            </div>
          `,
          className: 'custom-live-loco-marker',
          iconSize: [120, 32],
          iconAnchor: [60, 16],
        });

        trainMarkerRef.current = L.marker(trainPos, { icon: trainIcon, zIndexOffset: 1000 }).addTo(map);
        leafletMapRef.current = map;

        const bounds = L.latLngBounds([originPos, destPos, trainPos]);
        map.fitBounds(bounds, { padding: [40, 40] });
      }
    }).catch(() => {});

    return () => {
      isMounted = false;
    };
  }, [mapMode, originStation, destStation, locoId]);

  // Sync locomotive position on Leaflet Map
  useEffect(() => {
    if (trainMarkerRef.current && leafletMapRef.current) {
      trainMarkerRef.current.setLatLng([coords.lat, coords.lng]);
      leafletMapRef.current.panTo([coords.lat, coords.lng], { animate: true, duration: 0.4 });
    }
  }, [coords]);

  // Compute bounding box for fallback OpenStreetMap embed
  const osmEmbedUrl = useMemo(() => {
    const minLat = Math.min(coords.lat, destStation.lat) - 0.08;
    const maxLat = Math.max(coords.lat, destStation.lat) + 0.08;
    const minLng = Math.min(coords.lng, destStation.lng) - 0.08;
    const maxLng = Math.max(coords.lng, destStation.lng) + 0.08;
    return `https://www.openstreetmap.org/export/embed.html?bbox=${minLng}%2C${minLat}%2C${maxLng}%2C${maxLat}&layer=mapnik&marker=${coords.lat}%2C${coords.lng}`;
  }, [coords, destStation]);

  const cardinal = getCardinalDirection(bearing);

  const handleSendSmsPing = () => {
    setSmsSent(true);
    setTimeout(() => setSmsSent(false), 5000);
  };

  return (
    <div className="bg-white rounded-3xl border border-slate-200 shadow-xl overflow-hidden font-sans space-y-0">
      {/* ─── COMMAND HEADER ─── */}
      <div className="bg-slate-900 text-white p-5 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`w-3 h-3 rounded-full inline-block ${isBroadcasting ? 'bg-emerald-400 animate-ping' : 'bg-amber-400'}`} />
            <span className="text-[10px] font-mono font-bold text-emerald-400 uppercase tracking-wider">
              {isBroadcasting ? 'LIVE PHONE GPS BROADCAST ACTIVE' : 'REAL-TIME SATELLITE GPS TELEMETRY'}
            </span>
            <span className="text-slate-400 font-mono text-xs">• TRIP: {tripId}</span>
          </div>
          <h3 className="text-lg font-black text-white mt-1" style={{ fontFamily: "'Outfit', sans-serif" }}>
            {companyName} — Locomotive #{locoId}
          </h3>
          <p className="text-xs text-slate-400 mt-0.5 font-mono">
            Origin: <b className="text-slate-200">{originStation.name}</b> → Destination: <b className="text-emerald-300">{destStation.name}</b>
          </p>
        </div>

        {/* MAP VIEW SWITCHER */}
        <div className="flex items-center gap-2 bg-slate-800 p-1.5 rounded-xl border border-slate-700">
          <button
            onClick={() => setMapMode('MAP')}
            className={`px-3 py-1 rounded-lg text-xs font-bold font-mono transition-all ${
              mapMode === 'MAP' ? 'bg-brand text-white shadow-xs' : 'text-slate-300 hover:text-white'
            }`}
          >
             Live Map (OSM)
          </button>
          <button
            onClick={() => setMapMode('RADAR')}
            className={`px-3 py-1 rounded-lg text-xs font-bold font-mono transition-all ${
              mapMode === 'RADAR' ? 'bg-brand text-white shadow-xs' : 'text-slate-300 hover:text-white'
            }`}
          >
             Radar Vector
          </button>
        </div>
      </div>

      {/* ─── DYNAMIC MULTI-TRIP SELECTOR BAR WITH DATE FILTERING ─── */}
      <div className="bg-slate-800 p-3.5 px-5 border-b border-slate-700 flex flex-col lg:flex-row justify-between items-start lg:items-center gap-3">
        <div className="flex flex-wrap items-center gap-3 w-full lg:w-auto">
          {/* Quick Date Filters */}
          <div className="flex items-center gap-1 bg-slate-900/80 p-1 rounded-xl border border-slate-700">
            {(['ALL', 'TODAY', 'YESTERDAY'] as const).map((df) => (
              <button
                key={df}
                onClick={() => setGpsDateFilter(df)}
                className={`px-2.5 py-1 rounded-lg text-[10px] font-mono font-bold transition-all ${
                  gpsDateFilter === df ? 'bg-brand text-white shadow-xs' : 'text-slate-400 hover:text-white'
                }`}
              >
                {df === 'ALL' ? 'All Dates' : df === 'TODAY' ? ' Today' : ' Yesterday'}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 flex-1 sm:flex-initial">
            <span className="text-[10px] font-mono font-bold text-slate-300 uppercase tracking-wider shrink-0 flex items-center gap-1.5">
              <span></span> Track Train:
            </span>
            <select
              value={trip?.id || trip?.tripId || ''}
              onChange={(e) => handleTripChange(e.target.value)}
              className="bg-slate-900 text-white font-mono text-xs font-bold px-3 py-2 rounded-xl border border-slate-600 focus:ring-2 focus:ring-brand focus:outline-none w-full sm:w-80 cursor-pointer shadow-inner"
            >
              {allTrips.length === 0 && (
                <option value="">No Active Corridor Dispatches</option>
              )}
              {(() => {
                const filtered = allTrips.filter((t: any) => {
                  if (gpsDateFilter === 'ALL') return true;
                  const cat = StateEngine.getDateCategory(t.dispatchTime || t.createdAt || t.departedAt);
                  return cat === gpsDateFilter;
                });

                const todayTrips = filtered.filter((t: any) => StateEngine.getDateCategory(t.dispatchTime || t.createdAt || t.departedAt) === 'TODAY');
                const yesterdayTrips = filtered.filter((t: any) => StateEngine.getDateCategory(t.dispatchTime || t.createdAt || t.departedAt) === 'YESTERDAY');
                const olderTrips = filtered.filter((t: any) => {
                  const cat = StateEngine.getDateCategory(t.dispatchTime || t.createdAt || t.departedAt);
                  return cat !== 'TODAY' && cat !== 'YESTERDAY';
                });

                return (
                  <>
                    {todayTrips.length > 0 && (
                      <optgroup label={`── ${StateEngine.getTodayLabel()} Dispatches ──`}>
                        {todayTrips.map((t: any) => (
                          <option key={t.id} value={t.id}>
                             {t.tripId || t.id} — {t.company || 'Freight'} ({t.origin} → {t.destination}) [{t.status}]
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {yesterdayTrips.length > 0 && (
                      <optgroup label={`── ${StateEngine.getYesterdayLabel()} Dispatches ──`}>
                        {yesterdayTrips.map((t: any) => (
                          <option key={t.id} value={t.id}>
                            {t.status === 'ARRIVED' ? ' [ARRIVED] ' : ' '}
                            {t.tripId || t.id} — {t.company || 'Freight'} ({t.origin} → {t.destination}) [{t.status}]
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {olderTrips.length > 0 && (
                      <optgroup label="── Corridor Archive Dispatches ──">
                        {olderTrips.map((t: any) => (
                          <option key={t.id} value={t.id}>
                             {t.tripId || t.id} — {t.company || 'Freight'} ({t.origin} → {t.destination}) [{t.status}]
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </>
                );
              })()}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <span className={`text-[10px] font-mono font-extrabold px-2.5 py-1 rounded-full uppercase border ${
            trip?.status === 'RETURNING_EMPTY'
              ? 'bg-amber-950 text-amber-300 border-amber-800'
              : trip?.status === 'IN_TRANSIT'
              ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
              : trip?.status === 'ARRIVED'
              ? 'bg-purple-950 text-purple-300 border-purple-800'
              : 'bg-blue-950 text-blue-300 border-blue-800'
          }`}>
            {trip?.status === 'RETURNING_EMPTY' ? ' EMPTY REPOSITIONING' : trip?.status || (allTrips.length === 0 ? 'STANDBY' : 'ACTIVE')}
          </span>
          <span className="text-slate-300 text-xs font-mono font-bold bg-slate-900 px-3 py-1 rounded-xl border border-slate-700">
            {allTrips.length === 0 ? '0' : distanceKm} km remaining
          </span>
        </div>
      </div>

      {/* ─── DESTINATION ARRIVAL GEOFENCE ALERT ─── */}
      {Boolean(trip && (trip.id || trip.tripId)) && (trip?.status === 'ARRIVED' || (trip?.status === 'COMPLETED' && progress >= 100)) && (
        <div className="bg-gradient-to-r from-purple-950 via-indigo-950 to-slate-900 border-b-2 border-purple-500 text-white p-4 px-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-purple-500/20 border border-purple-500/40 text-purple-300 flex items-center justify-center font-black text-xl animate-bounce shrink-0">
              
            </div>
            <div>
              <h4 className="text-sm font-black text-white" style={{ fontFamily: "'Outfit', sans-serif" }}>
                {trip?.status === 'RETURNING_EMPTY'
                  ? `Empty Locomotive Returned to Origin Base [${destStation.name}]!`
                  : `Train Arrived at Destination Yard [${destStation.name}]!`}
              </h4>
              <p className="text-xs text-purple-200">
                {trip?.status === 'RETURNING_EMPTY'
                  ? `Repositioning run complete. Locomotive #${locoId} and rolling stock are ready for the next freight batch.`
                  : `Consignment ${tripId} is docked at siding. Ready for seal verification and wagon discharge tally.`}
              </p>
            </div>
          </div>
          {trip?.status !== 'RETURNING_EMPTY' && onArrivalUnload && (
            <button
              onClick={() => onArrivalUnload(trip)}
              className="bg-purple-600 hover:bg-purple-500 text-white font-black text-xs px-5 py-2.5 rounded-xl shadow-lg transition-all flex items-center gap-2 shrink-0 cursor-pointer animate-pulse"
            >
              <span> Begin Unloading Consignment →</span>
            </button>
          )}
        </div>
      )}

      {/* ─── ON-BOARD MONITORING ESCORT OFFICER BAR ─── */}
      <div className="bg-slate-950 text-white p-4 border-b border-slate-800 flex flex-col md:flex-row justify-between items-start md:items-center gap-4 font-sans">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-brand text-white flex items-center justify-center font-black text-sm shadow-md font-mono">
            
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-black text-white">{officer.name}</span>
              <span className="text-[9px] font-mono bg-slate-800 text-slate-300 px-2 py-0.5 rounded font-bold">
                ESCORT CABOOSE: {trip?.escortWagonId || 'BV 01'}
              </span>
              <span className="text-[9px] font-mono bg-emerald-950 text-emerald-300 border border-emerald-800 px-2 py-0.5 rounded font-bold">
                {signal}
              </span>
            </div>
            <span className="text-[10px] font-mono text-slate-400 block mt-0.5">
              Current Fix: <b className="text-emerald-400">{coords.lat.toFixed(5)}°, {coords.lng.toFixed(5)}°</b> {accuracy ? `(±${accuracy}m)` : ''} • Last Ping: {lastPing}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full md:w-auto flex-wrap">
          {/* PRIMARY PHONE GPS BROADCAST TOGGLE BUTTON */}
          <button
            onClick={togglePhoneGpsBroadcast}
            className={`text-xs font-extrabold px-4 py-2.5 rounded-xl transition-all shadow-md flex items-center justify-center gap-2 ${
              isBroadcasting
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white animate-pulse ring-2 ring-emerald-400'
                : 'bg-blue-600 hover:bg-blue-700 text-white'
            }`}
          >
            <span>{isBroadcasting ? ' Turn Off Phone GPS' : 'Real Phone GPS'}</span>
          </button>

          {/* PRESENTATION RAIL TRANSIT SIMULATOR (FOR LAPTOPS & DEMOS) */}
          {!isSimulating ? (
            <button
              onClick={startSimulation}
              className="bg-brand hover:bg-brand-dark text-white text-xs font-extrabold px-4 py-2.5 rounded-xl transition-all shadow-md flex items-center justify-center gap-1.5"
              title="Animates the map only. Records nothing against this consignment."
            >
              <span> Simulate Rail Movement (Demo — records nothing)</span>
            </button>
          ) : (
            <div className="flex items-center gap-1.5">
              <button
                onClick={pauseSimulation}
                className="bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold px-3 py-2.5 rounded-xl transition-all shadow-md flex items-center gap-1"
              >
                <span>⏸️ Pause</span>
              </button>
              <button
                onClick={resetSimulation}
                className="bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold px-3 py-2.5 rounded-xl transition-all border border-slate-600 flex items-center gap-1"
              >
                <span> Reset</span>
              </button>
            </div>
          )}

          <a
            href={`https://www.google.com/maps/dir/?api=1&origin=${coords.lat},${coords.lng}&destination=${destStation.lat},${destStation.lng}`}
            target="_blank"
            rel="noopener noreferrer"
            className="bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold px-3.5 py-2.5 rounded-xl transition-all border border-slate-700 flex items-center justify-center gap-1.5"
            title="Open real turn-by-turn route in Google Maps"
          >
            <span>Google Maps ↗</span>
          </a>

          <button
            onClick={() => setShowCallModal(true)}
            className="bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold px-3 py-2.5 rounded-xl transition-all border border-slate-700 flex items-center justify-center gap-1.5"
          >
            <span>Call Officer</span>
          </button>
        </div>
      </div>

      {/*
        CONFIRMED-RECEIPT BANNER

        An officer in the field needs to know the control room is actually
        receiving them, not that their own phone has a fix. These two were
        indistinguishable before: the map moved either way.
      */}
      {isBroadcasting && !broadcastError && (
        <div
          className={`border-b px-5 py-2.5 text-xs font-medium flex flex-wrap items-center justify-between gap-2 ${
            pendingFixes > 0
              ? 'bg-amber-500/15 border-amber-500/30 text-amber-100'
              : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-200'
          }`}
        >
          <span>
            {pendingFixes > 0 ? (
              <>
                No signal — holding {pendingFixes} position{pendingFixes === 1 ? '' : 's'} on this
                phone. They will send themselves when coverage returns; nothing is lost.
              </>
            ) : fixesSent === 0 ? (
              'Acquiring a fix. Nothing has reached the control room yet.'
            ) : (
              <>
                Control room has confirmed {fixesSent} position{fixesSent === 1 ? '' : 's'}.
                Reporting about once a minute.
              </>
            )}
          </span>
          <span className="text-[10px] uppercase font-bold tracking-wider opacity-80">
            {screenHeld
              ? 'Screen held on — keep the phone charged'
              : 'Keep this screen on, or tracking stops'}
          </span>
        </div>
      )}

      {/* GPS BROADCAST ERROR BANNER */}
      {broadcastError && (
        <div className="bg-rose-500/20 border-b border-rose-500/30 text-rose-200 px-5 py-2.5 text-xs font-medium flex items-center justify-between">
          <span>Alert: {broadcastError}</span>
          <button onClick={() => setBroadcastError(null)} className="text-white hover:underline text-[10px] uppercase font-bold">Dismiss</button>
        </div>
      )}

      {/* ─── LIVE INTERACTIVE MAP OR RADAR CANVAS ─── */}
      <div className="relative bg-slate-950 h-96 w-full overflow-hidden border-b border-slate-800">
        {mapMode === 'MAP' ? (
          /* REAL LEAFLET OPENSTREETMAP INTERACTIVE VIEW */
          <div className="w-full h-full relative">
            <div ref={mapContainerRef} className="w-full h-full z-0 bg-slate-900" />

            {/* LIVE OVERLAY COMPASS & TELEMETRY HUD */}
            <div className="absolute top-4 left-4 bg-slate-900/95 backdrop-blur-md p-3.5 rounded-2xl border border-slate-800 text-white space-y-1.5 text-xs shadow-2xl z-10 max-w-xs">
              <div className="flex items-center justify-between gap-3 border-b border-slate-800 pb-2">
                <span className="text-[10px] font-mono font-extrabold text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping inline-block" />
                  Live GPS Locked
                </span>
                <span className="font-mono font-black text-amber-400 text-sm">{speed} km/h</span>
              </div>

              <div className="space-y-1 font-mono text-[11px] pt-1">
                <p className="text-slate-300">
                  Phone Fix: <b className="text-white">{coords.lat.toFixed(5)}°, {coords.lng.toFixed(5)}°</b>
                </p>
                <p className="text-slate-300">
                  Target: <b className="text-emerald-300">{destStation.name}</b>
                </p>
                <p className="text-amber-300 font-bold">
                  Distance: {distanceKm} km remaining
                </p>
                <p className="text-slate-400 text-[10px]">
                  Bearing: {bearing}° ({cardinal}) • Ping: {lastPing}
                </p>
              </div>
            </div>

            {/* BOTTOM RIGHT DESTINATION BADGE */}
            <div className="absolute bottom-4 right-4 bg-slate-900/95 backdrop-blur-md p-3 rounded-2xl border border-slate-800 text-white text-right space-y-1 z-10 shadow-xl">
              <span className="text-[9px] font-mono uppercase font-bold text-slate-400 block">Freight Destination Siding</span>
              <p className="font-mono font-extrabold text-xs text-emerald-400">{destStation.code} Destination Yard</p>
              <p className="text-[10px] text-slate-300 font-mono">Corridor Completed: <b className="text-white">{progress}%</b></p>
            </div>
          </div>
        ) : (
          /* RADAR VECTOR VIEW (DYNAMIC GEOMETRIC PROJECTION) */
          <div className="w-full h-full relative flex items-center justify-center">
            <div
              className="absolute inset-0 opacity-20 pointer-events-none"
              style={{
                backgroundImage: `radial-gradient(${BRAND.green} 1px, transparent 1px)`,
                backgroundSize: '24px 24px',
              }}
            />

            <svg className="w-full h-full absolute inset-0 p-8" viewBox="0 0 800 240" preserveAspectRatio="none">
              {/* Rail Line Vector */}
              <line x1="80" y1="120" x2="720" y2="120" stroke="#334155" strokeWidth="8" strokeLinecap="round" />
              <line x1="80" y1="120" x2="720" y2="120" stroke={BRAND.green} strokeWidth="4" strokeDasharray="8 6" className="animate-pulse" />

              {/* Origin Station Point */}
              <g transform="translate(80, 120)">
                <circle r="12" fill="#1E293B" stroke={BRAND.green} strokeWidth="3" />
                <text y="28" fill="#E2E8F0" fontSize="11" fontFamily="sans-serif" fontWeight="bold" textAnchor="middle">
                  {originStation.code} ({originStation.name.split(' ')[0]})
                </text>
                <text y="-18" fill="#94A3B8" fontSize="9" fontFamily="monospace" textAnchor="middle">
                  ORIGIN
                </text>
              </g>

              {/* Destination Station Point */}
              <g transform="translate(720, 120)">
                <circle r="12" fill="#065F46" stroke="#34D399" strokeWidth="3" />
                <text y="28" fill="#E2E8F0" fontSize="11" fontFamily="sans-serif" fontWeight="bold" textAnchor="middle">
                  {destStation.code} ({destStation.name.split(' ')[0]})
                </text>
                <text y="-18" fill="#34D399" fontSize="9" fontFamily="monospace" fontWeight="bold" textAnchor="middle">
                  DESTINATION (0 km)
                </text>
              </g>

              {/* Dynamic Moving Train Marker based on actual progress */}
              {(() => {
                const trainX = 80 + (Math.min(100, Math.max(0, progress)) / 100) * 640;
                const trainY = 120;

                return (
                  <g transform={`translate(${trainX}, ${trainY})`}>
                    <circle cx="0" cy="0" r="22" fill={BRAND.green} fillOpacity="0.3" className="animate-ping" />
                    <circle cx="0" cy="0" r="14" fill={BRAND.green} stroke="#FFFFFF" strokeWidth="3" />
                    <text x="0" y="4" fill="#FFFFFF" fontSize="12" fontWeight="900" textAnchor="middle">
                      
                    </text>

                    {/* CALLOUT BADGE ABOVE TRAIN */}
                    <g transform="translate(0, -32)">
                      <rect x="-80" y="-14" width="160" height="24" rx="6" fill="#0F172A" stroke={BRAND.green} strokeWidth="1.5" />
                      <text x="0" y="2" fill={BRAND.green} fontSize="9" fontFamily="monospace" fontWeight="bold" textAnchor="middle">
                        {speed} km/h • {distanceKm} km left → {cardinal}
                      </text>
                    </g>
                  </g>
                );
              })()}
            </svg>

            {/* RADAR METRICS HUD */}
            <div className="absolute top-4 left-4 bg-slate-900/90 backdrop-blur-md p-3 rounded-2xl border border-slate-800 text-white space-y-1 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-mono font-bold text-slate-400 uppercase">Live Speed</span>
                <span className="font-mono font-black text-brand text-sm">{speed} km/h</span>
              </div>
              <div className="text-[10px] font-mono text-slate-300">
                Coords: {coords.lat.toFixed(4)}°, {coords.lng.toFixed(4)}°
              </div>
              <div className="text-[10px] font-mono text-amber-300">
                Distance: {distanceKm} km to {destStation.code}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ─── CORRIDOR PROGRESS BAR & TELEMETRY STATS ─── */}
      <div className="p-5 space-y-4 font-sans bg-white">
        <div className="space-y-2">
          <div className="flex justify-between items-center text-xs font-bold flex-wrap gap-2">
            <span className="text-slate-700 uppercase font-mono">Origin: {originStation.name}</span>
            <span className="text-brand font-mono font-extrabold text-sm">{progress}% Corridor Completed</span>
            <span className="text-slate-700 uppercase font-mono">Target: {destStation.name}</span>
          </div>

          <div className="h-3.5 bg-slate-100 rounded-full overflow-hidden relative border border-slate-200">
            <div
              className="h-full bg-gradient-to-r from-emerald-500 to-brand rounded-full transition-all duration-700 shadow-inner"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs text-center font-sans">
          <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200">
            <span className="text-[9px] uppercase font-bold text-slate-400 block">Distance to Siding</span>
            <span className="font-black text-slate-900 text-sm font-mono">{distanceKm} KM</span>
          </div>

          <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200">
            <span className="text-[9px] uppercase font-bold text-slate-400 block">Bearing / Heading</span>
            <span className="font-mono font-black text-emerald-700 text-sm">{bearing}° ({cardinal})</span>
          </div>

          <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200">
            <span className="text-[9px] uppercase font-bold text-slate-400 block">On-Board Escort</span>
            <span className="font-extrabold text-slate-900 truncate block">{officer.name}</span>
          </div>

          <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200">
            <span className="text-[9px] uppercase font-bold text-slate-400 block">Phone Hotline</span>
            <span className="font-mono font-bold text-brand">{officer.phone}</span>
          </div>
        </div>
      </div>

      {/* ─── CALL ESCORT OFFICER MODAL ─── */}
      {showCallModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 max-w-md w-full border border-slate-200 shadow-2xl space-y-4 font-sans text-center">
            <div className="w-12 h-12 bg-emerald-50 text-brand rounded-full flex items-center justify-center font-black text-xl mx-auto border border-emerald-200 font-mono">
              
            </div>
            <div>
              <h3 className="text-lg font-black text-slate-900">Call On-Board Escort Officer</h3>
              <p className="text-xs text-slate-500 mt-1 font-medium">
                Initiating voice call to {officer.name} on duty aboard Locomotive #{locoId}.
              </p>
            </div>

            <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 font-mono space-y-1">
              <span className="text-xs font-bold text-slate-400 block">PHONE NUMBER</span>
              <span className="text-lg font-black text-brand">{officer.phone}</span>
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => setShowCallModal(false)}
                className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs py-3 rounded-xl transition-all"
              >
                Cancel
              </button>
              <a
                href={`tel:${officer.phone}`}
                className="flex-1 bg-brand hover:bg-brand-dark text-white font-extrabold text-xs py-3 rounded-xl transition-all shadow-md flex items-center justify-center gap-2"
              >
                <span>Dial Number Now →</span>
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
