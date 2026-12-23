# encore app version: the release tag is app-v<APP_VERSION> (the release workflow checks the tag)
APP_VERSION = "1.2.2"
# the ai engine is only the ai runtime (torch, demucs, ...); the analysis code (pipeline.py) comes
# from the app, so an app update keeps the installed engine. bump ENGINE_VERSION when the runtime
# changes; the release workflow checks ENGINE_FINGERPRINT (python backend/engine_fingerprint.py)
ENGINE_VERSION = 2
ENGINE_FINGERPRINT = "3e8856f5a0a14121"
RELEASES = "https://github.com/willy-docksha/encore-player/releases"
# which encore app endpoints the ui may use; the online site's /api/ui says what its ui needs (api/ui.js API).
# a newer ui is only pulled in when it needs no more than this app offers.
# 3: cors for the online site to drive breakdown across origins (the online ui needs health.ui_api >= 3)
# 4: POST /api/jobs/{id}/other, notes of the strings / synths track
UI_API = 4
