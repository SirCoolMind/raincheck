// "How this works": the versioned verdict rule in plain language, plus attribution. Shown in Settings → About.
import { el } from './dom';
import { versionLabel } from '../version';
import { RULE_VERSION, RAIN_MMH, LIGHT_MMH, HEAVY_MMH, RADAR_WINDOW_MIN, RADAR_CLEAR_WINDOW_MIN, RADAR_AREA_CLEAR_WINDOW_MIN } from '../core/verdict';

export function mountHow(root: HTMLElement): void {
  const d = el('div', { class: 'how' });
  d.append(
    el('h3', { class: 'set-h', text: `How this works (RainCheck ${versionLabel()}, rule ${RULE_VERSION})` }),
    el('p', {
      text: 'Your drive is cut into ~5-minute stretches. Each stretch gets the forecast for the time you reach it, not for now. Drive times come from OSRM road speeds, scaled so the whole trip takes your trip length (by default the route driving time plus 25% for traffic).',
    }),
    el(
      'ol',
      {},
      el('li', { text: `A source is wet at ≥ ${RAIN_MMH} mm/h and heavy at ≥ ${HEAVY_MMH} mm/h. ${LIGHT_MMH}–${RAIN_MMH} mm/h is only light: when paired with low rain probability (< 25%), tropical drizzle smear is down-weighted so light clutter does not trigger false alarms.` }),
      el('li', { text: 'Models vote with weights based on native resolution (ECMWF IFS 9 km carries the highest weight; 3–6-hourly models like JMA and AIFS carry lower weight) and live agreement with the last 2 hours of radar along your route.' }),
      el('li', { text: 'No data: no source returned a value. Heavy: weighted majority ≥ 4 mm/h. Rain: weighted majority ≥ 1 mm/h. Possible: ≥ 2 wet sources or weighted majority ≥ 0.4 mm/h. Dry: anything less.' }),
      el('li', { text: 'Confidence “5/7 · 78% chance” = sources backing the verdict / answering sources, plus calibrated rain probability.' }),
      el('li', { text: `Radar decodes Universal Blue dBZ into mm/h (filtering clear-air clutter < 15 dBZ) and tracks storm motion across recent frames to project cells up to ${RADAR_WINDOW_MIN} min ahead along each stretch corridor.` }),
      el('li', { text: `Within 35 min of your ETA, an approaching storm core overrides the model vote up to Rain or Heavy; up to ${RADAR_WINDOW_MIN} min, approaching radar raises the verdict.` }),
      el('li', { text: `When the upstream path is clear (within ${RADAR_CLEAR_WINDOW_MIN} min, or ${RADAR_AREA_CLEAR_WINDOW_MIN} min when clear within ~28 km), the verdict drops one level (or straight to Dry when clear within ~28 km and < 20 min away). If rain passed in the last hour, the answer notes wet roads.` }),
      el('li', { text: 'MET Malaysia district forecasts are shown as context only. They do not vote.' }),
    ),
    el('p', {
      text: 'Seven voters: ECMWF IFS (9 km), UK Met Office (10 km), ECMWF AIFS (AI), ICON (13 km), GFS and JMA via Open-Meteo, plus MET Norway (hourly). Open-Meteo’s “best match” is left out to avoid double-voting. The radar and MET Malaysia do not vote. All values are shown in mm/h.',
    }),
    el('p', {
      text: 'Be honest with yourself: tropical showers are small and fast. A forecast is a chance, not a promise.',
    }),
    el('h3', { class: 'set-h', text: 'Your data' }),
    el('p', {
      text: 'Your trips are saved only in this browser. There is no account and nothing about you is stored on the server. To get the forecast, the server asks the weather and routing services about rounded points on your route (about 1 km); those answers are cached and shared by everyone, not linked to you. Share links keep the trip after the # in the address, which browsers never send to the server.',
    }),
    el('p', {
      text: 'RainCheck uses free data services. To stay within their free limits, answers are cached and each service has a daily cap on this site; if one is reached, you see the last saved data until midnight.',
    }),
    el(
      'p',
      { class: 'attrib' },
      'Data: ',
      link('Open-Meteo', 'https://open-meteo.com/'),
      ', ',
      link('MET Norway', 'https://api.met.no/'),
      ', ',
      link('MET Malaysia via data.gov.my', 'https://developer.data.gov.my/'),
      ', ',
      link('RainViewer', 'https://www.rainviewer.com/'),
      ', ',
      link('OSRM', 'https://project-osrm.org/'),
      ', ',
      link('Nominatim', 'https://nominatim.org/'),
      '. Map © ',
      link('CARTO', 'https://carto.com/attributions'),
      ' © ',
      link('OpenStreetMap contributors', 'https://www.openstreetmap.org/copyright'),
      '.',
    ),
  );
  root.append(d);
}

function link(text: string, href: string): HTMLAnchorElement {
  return el('a', { href, rel: 'noopener', target: '_blank', text });
}
