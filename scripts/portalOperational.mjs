// Deliberate separate entrypoint for an internal operational preview. Never
// imports the legacy production server or executes database migrations.
import './wp05ServeStaging.mjs';
