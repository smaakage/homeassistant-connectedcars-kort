"""Trip routes for the bundled dashboard card.

Everything goes through Home Assistant's authenticated WebSocket connection.
There is no public page, and the card loads no code from other hosts.
"""

from datetime import UTC, datetime, timedelta
import json
import logging
from pathlib import Path
import time

import voluptuous as vol

from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.components import websocket_api
from homeassistant.components.frontend import add_extra_js_url
from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

FRONTEND_DIR = Path(__file__).parent / "frontend"
CARD_FILE = "connectedcars-trip-map.js"
SETUP_KEY = f"{DOMAIN}_trips_map"

# How long fetched trips are reused, so reloading a dashboard skips the round
# trip to Connected Cars.
CACHE_SECONDS = 5 * 60
MAX_TRIPS = 200

# The core map_tiles proxy publishes its rotating access token in hass.data.
MAP_TILES_DOMAIN = "map_tiles"


async def async_setup_trips_map(hass: HomeAssistant) -> None:
    """Serve the card and register the WebSocket commands (once)."""
    if SETUP_KEY in hass.data:
        return
    hass.data[SETUP_KEY] = {}

    manifest = await hass.async_add_executor_job(
        (Path(__file__).parent / "manifest.json").read_text
    )
    # The version in the path makes browsers pick up a new release at once.
    base = f"/{DOMAIN}/frontend/{json.loads(manifest)['version']}"
    await hass.http.async_register_static_paths(
        [StaticPathConfig(base, str(FRONTEND_DIR), True)]
    )
    add_extra_js_url(hass, f"{base}/{CARD_FILE}")
    websocket_api.async_register_command(hass, ws_trips)
    websocket_api.async_register_command(hass, ws_tile_token)


def _tile_token(hass):
    """Current access token of the core map tiles proxy, or None without one."""
    tokens = hass.data.get(MAP_TILES_DOMAIN)
    try:
        return tokens[-1] if tokens else None
    except (IndexError, KeyError, TypeError):
        return None


def _epoch(value):
    """ISO-8601 string to epoch seconds, or None."""
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def trip_track(trip):
    """GPS track as sorted [lat, lon, epoch]; falls back to start and end."""
    track = []
    for pos in trip.get("positions") or []:
        ts = _epoch(pos.get("time"))
        lat, lon = pos.get("latitude"), pos.get("longitude")
        if ts is not None and lat is not None and lon is not None:
            track.append([round(lat, 6), round(lon, 6), int(ts)])
    track.sort(key=lambda point: point[2])
    if len(track) > 1:
        return track
    ends = []
    for key in ("start", "end"):
        lat, lon = trip.get(f"{key}Latitude"), trip.get(f"{key}Longitude")
        if lat is not None and lon is not None:
            ts = _epoch(trip.get(f"{key}Time")) or 0
            ends.append([round(lat, 6), round(lon, 6), int(ts)])
    return ends


def trip_events(trip, track):
    """Place each detected driving event on the track by its time."""
    events = []
    for event in trip.get("profilings") or []:
        ts = _epoch(event.get("time"))
        if ts is None or not track:
            continue
        kind, _, severity = str(event.get("type", "")).rpartition("_")
        lat, lon = track[-1][:2]
        if ts <= track[0][2]:
            lat, lon = track[0][:2]
        else:
            for before, after in zip(track, track[1:]):
                if before[2] <= ts <= after[2]:
                    span = after[2] - before[2]
                    frac = (ts - before[2]) / span if span else 0
                    lat = before[0] + frac * (after[0] - before[0])
                    lon = before[1] + frac * (after[1] - before[1])
                    break
        events.append(
            {
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "kind": kind,
                "severity": severity,
                "time": event.get("time"),
                "g": event.get("gForce"),
            }
        )
    return events


def build_trip(trip):
    """Trip as sent to the card, or None when there is no route to draw."""
    track = trip_track(trip)
    if len(track) < 2:
        return None
    return {
        "start": trip.get("startTime"),
        "end": trip.get("endTime"),
        "km": trip.get("mileage"),
        "minutes": trip.get("duration"),
        "from": trip.get("startAddressString"),
        "to": trip.get("endAddressString"),
        "fuel": trip.get("fuelUsed"),
        "kwh": trip.get("electricityUsed"),
        "path": [[lat, lon] for lat, lon, _ in track],
        "events": trip_events(trip, track),
    }


async def _vehicle_trips(hass, client, vehicle, days):
    """Trips of one vehicle, cached for a few minutes."""
    cache = hass.data[SETUP_KEY]
    now = time.monotonic()
    for key in [key for key, value in cache.items() if value[0] <= now]:
        del cache[key]
    key = (vehicle["vin"], days)
    if key in cache:
        return cache[key][1]
    since = datetime.now(UTC) - timedelta(days=days)
    trips = await client.get_trips(
        vehicle["id"],
        from_iso=since.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        limit=MAX_TRIPS,
        include_events=True,
        include_positions=True,
    )
    if trips is None:
        return None
    result = [built for trip in trips if (built := build_trip(trip))]
    cache[key] = (now + CACHE_SECONDS, result)
    return result


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/trips_map",
        vol.Optional("days", default=3): vol.All(int, vol.Range(min=1, max=90)),
    }
)
@websocket_api.async_response
async def ws_trips(hass, connection, msg):
    """Send every vehicle's trips that the user may see."""
    registry = er.async_get(hass)
    vehicles = []
    for config in list(hass.data.get(DOMAIN, {}).values()):
        client = config["connectedcarsclient"]
        try:
            instances = await client.get_vehicle_instances()
        except Exception:
            _LOGGER.exception("Could not list vehicles")
            instances = []
        for vehicle in instances or []:
            entity_id = registry.async_get_entity_id(
                "device_tracker", DOMAIN, f"{DOMAIN}-{vehicle['vin']}-GeoLocation"
            )
            # Routes reveal at least as much as the tracker does.
            if entity_id is None or not connection.user.permissions.check_entity(
                entity_id, POLICY_READ
            ):
                continue
            try:
                trips = await _vehicle_trips(hass, client, vehicle, msg["days"])
            except Exception:
                _LOGGER.exception("Could not fetch trips for %s", entity_id)
                trips = None
            vehicles.append(
                {
                    "entity_id": entity_id,
                    "name": f"{vehicle['make']} {vehicle['model']}",
                    "trips": trips or [],
                    "failed": trips is None,
                    "truncated": len(trips or []) >= MAX_TRIPS,
                }
            )
    connection.send_result(
        msg["id"], {"vehicles": vehicles, "tile_token": _tile_token(hass)}
    )


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/tile_token"})
@callback
def ws_tile_token(hass, connection, msg):
    """Send the current token of Home Assistant's own map tile proxy."""
    connection.send_result(msg["id"], {"tile_token": _tile_token(hass)})
