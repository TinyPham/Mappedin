/** SDK 6.9.1 attaches models to floor containers. A direct upper-floor URL can
 * leave lower containers hidden until the first floor switch. Keep those
 * containers available; the SDK still controls their geometry/footprints.
 * Model dimensions and database values are deliberately untouched.
 */
export function installLegacyInterfloorModels(mapView) {
  const refresh = () => {
    const current = mapView.currentFloor;
    if (!current) return;
    for (const floor of mapView.currentFloorStack?.floors || []) {
      if (floor.elevation < current.elevation) mapView.updateState(floor, {visible: true});
    }
  };
  mapView.on('floor-change', refresh);
  refresh();
  return () => mapView.off('floor-change', refresh);
}
