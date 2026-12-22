import {GROUND_FLOOR_ID} from '../config/selectableFloors.js';

const lookup = (rows, id) => rows?.find(row => String(row.id) === String(id))?.icon;

// Display only. A fallback must never create a category assignment or change routing.
export function categoryIconPath(object, location, floorId, catalog = {}) {
  const subId = location?.subCategoryId ?? location?.SubCategoryID;
  const assigned = location?.subCategoryIcon || location?.subCategoryIconPath ||
    (subId != null && lookup(catalog.subcategories, subId));
  if (assigned) return assigned;
  if (floorId !== GROUND_FLOOR_ID) return null;

  // Mappedin also calls some escalators "stairs". The catalogue takes precedence.
  if (subId != null) return lookup(catalog.categories, location.categoryId ?? location.CategoryID) || null;
  if (object.type === 'elevator') return lookup(catalog.subcategories, 60) || 'Connection/elevator.png';
  if (object.type === 'escalator') return lookup(catalog.subcategories, 62) || 'Connection/escalator.png';
  if (object.type === 'stairs' || object.type === 'stairway') return '/map-icons/stairs.svg';
  // T1 AreaList IDs for the arrivals hall and service road have no assigned subcategory.
  if (location?.AreaListID === 99) return lookup(catalog.categories, 18) || 'arrivalflightprocedures.png';
  if (location?.AreaListID === 101) return lookup(catalog.subcategories, 181) || 'airportservice.png';
  return null;
}
