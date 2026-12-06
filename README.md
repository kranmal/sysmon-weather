# wxmon

A live weather monitor styled like a system monitor (htop/btop). One static HTML file, no build step, no API keys.

![wxmon overview](docs/overview.png)

## Features

- **Conditions:** temperature, feels-like, humidity, cloud, wind, gusts, rain, pressure and UV as bar meters.
- **48h forecast:** toggleable metrics (temp, feels-like, gust, wind, rain probability, humidity, cloud, pressure, precipitation). Temperatures are labelled every 6 hours with the high and low marked. Hover for exact values at any hour.
- **Weather warnings:** official NWS alerts for US locations, plus warnings derived from the forecast anywhere (strong wind, heavy rain, heat, cold, thunderstorm, heavy snow). Severe and extreme warnings raise a banner.
- **Seismic:** USGS earthquake feed for the last 24 hours, either near you (500 km, M2.5+) or worldwide (M4.5+). New quakes of note raise a banner and an optional beep.
- **Radar map:** animated rain radar (RainViewer) over OpenStreetMap, with your location and recent quakes plotted.
- **Hourly table:** the next 48 hours at a glance.

## Storm scenario

Simulated data, not a real event: a severe thunderstorm warning raises the red banner, official and derived warnings are listed by severity, the forecast shows the wind and rain peak, and nearby quakes are plotted on the map. Radar is empty because this view uses sample data.

![wxmon storm warning scenario](docs/storm-warning.png)

## Run it

Browsers only allow location access on `localhost` or HTTPS, so serve the folder rather than opening the file directly:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>. Use the search box to pick a city, or "here" to use your browser location. Your last location is remembered in `localStorage`.

## Desktop app and widgets

The same dashboard also runs as an Electron desktop app with a tray icon and always-on-top desktop widgets.

```sh
npm install
npm start
```

- Closing the window hides it to the tray, so the widgets keep updating. Quit from the tray menu. If your desktop has no tray, the window closes normally; you can also start with `npm start -- --quit-on-close` or untick "Close button hides to tray".
- The tray menu toggles three widgets (medium, small, quake), always-on-top, notifications and launch at login. Drag a widget to move it; its position is remembered. Widgets show a "stale" marker when the data stops updating.
- Severe warnings and nearby quakes also raise a native desktop notification (each warning once, at most 5 notifications a minute).
- The "here" button is hidden in the desktop app, because Electron has no geolocation service. Search for a city instead; it is remembered.
- Launch at login writes `~/.config/autostart/wxmon.desktop` (Linux only) and points at this folder.

## Tests

```sh
npm test
```

The pure logic (warning thresholds, forecast-hour and time-zone handling, distance, and validation of untrusted data) lives in `lib.js` and is covered by `test/lib.test.js`.

## Data sources

| Data | Source |
|------|--------|
| Weather and forecast, geocoding | [Open-Meteo](https://open-meteo.com) |
| US weather alerts | [National Weather Service](https://www.weather.gov/documentation/services-web-api) |
| Earthquakes | [USGS](https://earthquake.usgs.gov/earthquakes/feed/) |
| Rain radar | [RainViewer](https://www.rainviewer.com/api.html) (zoom 7 maximum) |
| Base map | [OpenStreetMap](https://www.openstreetmap.org/copyright) via [Leaflet](https://leafletjs.com) |

## Limits

- Earthquake detection is polling, not a seismograph. The feed is checked every 60 seconds and USGS reports lag the event by a few minutes. Do not rely on it for safety.
- Warnings derived from the forecast use fixed thresholds and are not official. For official warnings outside the US, check your national weather service.
- Weather refreshes every 10 minutes.
- Privacy: your coordinates are sent to Open-Meteo, NWS (US only) and USGS to fetch data. OpenStreetMap tile requests reveal the map area you view (tile numbers), plus a fixed User-Agent and Referer.
- The map uses the public OpenStreetMap tile server, which is meant for light use. Leaflet 1.9.4 is bundled in `vendor/leaflet` (BSD-2-Clause), and the page has a strict Content-Security-Policy.

## License

[MIT](LICENSE)
