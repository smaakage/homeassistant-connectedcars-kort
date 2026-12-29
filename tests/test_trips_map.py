"""Tests with invented vehicles and routes."""

from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from homeassistant.helpers import entity_registry as er

from custom_components.connectedcars_io.const import DOMAIN
from custom_components.connectedcars_io.trips_map import build_trip

VIN = "TESTVIN0000000001"
VEHICLE = {"id": 1, "vin": VIN, "make": "Test", "model": "Car", "name": "Test Car", "licensePlate": "", "has": []}
TRIP = {
    "startTime": "2026-01-01T10:00:00.000Z",
    "endTime": "2026-01-01T10:10:00.000Z",
    "mileage": 5.0,
    "duration": 10,
    "positions": [
        {"latitude": 55.2, "longitude": 10.2, "time": "2026-01-01T10:10:00.000Z"},
        {"latitude": 55.0, "longitude": 10.0, "time": "2026-01-01T10:00:00.000Z"},
    ],
    "profilings": [{"type": "turn_left_high", "time": "2026-01-01T10:05:00.000Z", "gForce": 0.5}],
}


def test_build_trip_sorts_route_and_places_event():
    trip = build_trip(TRIP)
    assert trip["path"] == [[55.0, 10.0], [55.2, 10.2]]
    event = trip["events"][0]
    assert (event["lat"], event["lon"]) == (55.1, 10.1)
    assert (event["kind"], event["severity"]) == ("turn_left", "high")


def test_build_trip_without_positions():
    ends = {"startLatitude": 55.0, "startLongitude": 10.0, "endLatitude": 55.1, "endLongitude": 10.1}
    assert build_trip({**TRIP, "positions": None, **ends})["path"] == [[55.0, 10.0], [55.1, 10.1]]
    assert build_trip({**TRIP, "positions": []}) is None


@pytest.fixture
async def client(hass):
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"email": "a@example.com", "password": "x", "namespace": "semler:minseat", "map_token": "old"},
    )
    entry.add_to_hass(hass)
    with patch("custom_components.connectedcars_io.ConnectedCarsClient") as mock:
        mock.return_value.get_vehicle_instances = AsyncMock(return_value=[VEHICLE])
        mock.return_value.get_trips = AsyncMock(return_value=[TRIP])
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()
        assert "map_token" not in entry.data
        yield mock.return_value
        assert await hass.config_entries.async_unload(entry.entry_id)


def _register_tracker(hass):
    return er.async_get(hass).async_get_or_create("device_tracker", DOMAIN, f"{DOMAIN}-{VIN}-GeoLocation").entity_id


async def test_trips_are_sent_and_cached(hass, client, hass_ws_client):
    entity_id = _register_tracker(hass)
    ws = await hass_ws_client(hass)
    for number in (1, 2):
        await ws.send_json({"id": number, "type": f"{DOMAIN}/trips_map", "days": 7})
        reply = await ws.receive_json()
        assert reply["success"]
        (vehicle,) = reply["result"]["vehicles"]
        assert vehicle["entity_id"] == entity_id
        assert len(vehicle["trips"]) == 1
        assert VIN not in str(reply)
    assert client.get_trips.await_count == 1


async def test_failure_is_reported(hass, client, hass_ws_client):
    _register_tracker(hass)
    client.get_trips.return_value = None
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": f"{DOMAIN}/trips_map"})
    assert (await ws.receive_json())["result"]["vehicles"][0]["failed"]


async def test_user_without_access_gets_nothing(hass, client, hass_ws_client, hass_admin_user):
    _register_tracker(hass)
    hass_admin_user.groups = []
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": f"{DOMAIN}/trips_map"})
    assert (await ws.receive_json())["result"]["vehicles"] == []


async def test_card_is_served_but_no_public_map(hass, client, hass_client_no_auth):
    http = await hass_client_no_auth()
    base = f"/{DOMAIN}/frontend/2.0.0"
    for name in ("connectedcars-trip-map.js", "vendor/maplibre-gl.mjs", "vendor/maplibre-gl-worker.mjs"):
        response = await http.get(f"{base}/{name}")
        assert response.status == 200
        assert "javascript" in response.headers["Content-Type"]
    assert (await http.get(f"/api/{DOMAIN}/trips_map/old")).status == 404
