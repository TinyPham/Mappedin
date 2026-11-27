// Match the EPSG:3857 edges rendered by the outdoor GeoJSON layer. This is
// display interpolation between sourced vertices, never additional route data.
export function airTrackLatitudeAt(from,to,fraction){
 const y=latitude=>Math.log(Math.tan(Math.PI/4+
  Math.max(-85.0511287798,Math.min(85.0511287798,latitude))*Math.PI/360));
 return (2*Math.atan(Math.exp(y(from)+(y(to)-y(from))*fraction))-Math.PI/2)*180/Math.PI;
}

/** Split the displayed Mercator edge, preserving its illustrative elevation. */
export function splitProjectedAirEdge(a,b){
 if(Math.abs(b.longitude-a.longitude)<=180)return [[a,b]];
 const boundary=a.longitude>=0?180:-180,unwrapped=b.longitude+(boundary>0?360:-360);
 const fraction=(boundary-a.longitude)/(unwrapped-a.longitude);
 const attributes={latitude:airTrackLatitudeAt(a.latitude,b.latitude,fraction),
  ...(Number.isFinite(a.visualAltitudeMeters)&&Number.isFinite(b.visualAltitudeMeters)?{
   visualAltitudeMeters:a.visualAltitudeMeters+(b.visualAltitudeMeters-a.visualAltitudeMeters)*fraction,
   airDisplayFloorId:a.airDisplayFloorId}:{})};
 return [[a,{...attributes,longitude:boundary}],[{...attributes,longitude:-boundary},b]];
}
