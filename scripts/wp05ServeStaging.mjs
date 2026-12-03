// Compatibility CLI for the isolated WP05 staging portal.
import { startPortalServer } from './portalServerRuntime.mjs';

await startPortalServer({ operational: false });
