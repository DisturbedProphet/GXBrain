"""Run the GXBrain backend with `python -m gxbrain.main`."""
import logging

from aiohttp import web

from .config import Config
from .server import create_app


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config = Config.from_env()
    # Default request-line logging would record the pairing token in /auth URLs.
    web.run_app(create_app(config), host=config.host, port=config.port,
                access_log=None, handler_cancellation=True)


if __name__ == "__main__":
    main()
