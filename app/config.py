from __future__ import annotations

from pathlib import Path
from typing import Optional

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    host: str = "0.0.0.0"
    port: int = 8080
    public_base_url: str = "http://127.0.0.1:8080"

    mqtt_broker: str = "broker.emqx.io"
    mqtt_port: int = 1883
    mqtt_username: str = ""
    mqtt_password: str = ""
    mqtt_client_id: str = "ne301-cloud-mgr"

    data_dir: Path = Path("./data")

    admin_user: str = ""
    admin_password: str = ""
    # HMAC secret for signed HttpOnly session cookies (empty = auto-generate & persist in SQLite)
    session_secret: str = ""
    # Session cookie lifetime in hours (default 7 days)
    session_ttl_hours: int = 168
    # Override Secure flag on session cookie (None = auto-detect from HTTPS)
    cookie_secure: Optional[bool] = None
    # Expose FastAPI /docs, /redoc, /openapi.json (disabled by default for public safety)
    enable_docs: bool = False

    # Minutes without uplink before passive/unknown device is marked offline
    offline_timeout_min: int = 10
    # Default per-device image archive quota in MB (FIFO evicts oldest images)
    default_device_storage_mb: int = 100

    # CT-Remote/1 presence tracking mode: auto | birth_lwt | emqx_sys | passive
    presence_mode: str = "auto"
    # Optional Broker native presence (EMQX $SYS/brokers/+/clients/+/connected|disconnected)
    emqx_sys_enable: bool = False

    @property
    def db_path(self) -> Path:
        return self.data_dir / "mgr.db"

    @property
    def firmware_dir(self) -> Path:
        return self.data_dir / "firmware"

    @property
    def images_dir(self) -> Path:
        return self.data_dir / "images"

    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.firmware_dir.mkdir(parents=True, exist_ok=True)
        self.images_dir.mkdir(parents=True, exist_ok=True)


settings = Settings()