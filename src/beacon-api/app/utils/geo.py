"""Small geographic helpers shared by services."""
import math
from typing import Tuple

EARTH_RADIUS_KM = 6371.0


def haversine_distance(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great circle distance between two points in km."""
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (math.sin(d_lat / 2) ** 2 +
         math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) *
         math.sin(d_lon / 2) ** 2)
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return EARTH_RADIUS_KM * c


def bounding_box(lat: float, lon: float, radius_km: float) -> Tuple[float, float, float, float]:
    """A (min_lat, max_lat, min_lon, max_lon) box that contains the circle.

    Used as a cheap SQL prefilter before the exact haversine check. Longitude
    degrees shrink towards the poles, so the box widens with latitude.
    """
    d_lat = radius_km / 111.0
    cos_lat = math.cos(math.radians(lat))
    d_lon = radius_km / (111.0 * cos_lat) if cos_lat > 1e-6 else 180.0
    return lat - d_lat, lat + d_lat, lon - d_lon, lon + d_lon
