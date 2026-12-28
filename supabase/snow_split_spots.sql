-- One-time data step for snow invoicing (NOT run automatically; run only once Isaac says yes).
-- The client sheets bill a property's parking lot and its sidewalks separately at four Rental Professionals
-- sites, often on different days, but the board has one spot for each. This adds a separate SIDEWALKS spot for
-- each (same address and pin as the lot), on the SR Mag Trailer route where the other sidewalk spots are, plus
-- the Cattail Creek Parks A&B spot (on the City Parks sheet, missing from the board) on the ATV route.
-- Nothing existing is changed or removed. Each new spot starts "to do", unassigned, at the end of its route.

with src as (
  select p.id, p.name, p.address, p.lat, p.lng, x.new_name
  from public.snow_dispatch_places p
  join (values
    ('Warbler lot',               'Warbler sidewalks'),
    ('Aiden Place I & II (Longbow Ln) lot', 'Aiden Place I & II (Longbow Ln) sidewalks'),
    ('1902–1908 W. Koch lot',     '1902–1908 W. Koch sidewalks'),
    ('1515 Black',                '1515 Black sidewalks')
  ) as x(old_name, new_name) on x.old_name = p.name
),
new_places as (
  insert into public.snow_dispatch_places (name, address, lat, lng)
  select new_name, address, lat, lng from src
  where not exists (select 1 from public.snow_dispatch_places q where q.name = src.new_name)
  returning id, name
)
insert into public.snow_dispatch_locations (route_id, place_id, position)
select r.id, np.id, coalesce((select max(position) from public.snow_dispatch_locations where route_id = r.id), -1) + row_number() over (order by np.name)
from new_places np
cross join (select id from public.snow_dispatch_routes where name = 'SR Mag Trailer') r;

with new_place as (
  insert into public.snow_dispatch_places (name, address)
  select 'Cattail Creek Parks A&B', 'Cattail Creek Park, Bozeman, MT 59718'
  where not exists (select 1 from public.snow_dispatch_places where name = 'Cattail Creek Parks A&B')
  returning id
)
insert into public.snow_dispatch_locations (route_id, place_id, position)
select r.id, np.id, coalesce((select max(position) from public.snow_dispatch_locations where route_id = r.id), -1) + 1
from new_place np cross join (select id from public.snow_dispatch_routes where name = 'ATV') r;
