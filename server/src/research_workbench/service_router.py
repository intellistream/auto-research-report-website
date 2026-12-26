"""Explicit ownership of the service used by an HTTP route group."""

from typing import Generic, TypeVar

from fastapi import APIRouter

Service = TypeVar("Service")


class ServiceRouter(APIRouter, Generic[Service]):
    """Keep the constructed domain service available for startup and teardown."""

    def __init__(self, service: Service, **options):
        super().__init__(**options)
        self.service = service
