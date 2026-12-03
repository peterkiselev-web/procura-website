-- The price each customer agreed to, saved on their rental, so a later price change never touches rentals already
-- out (lib/rental/service.js, termsOf). Safe to run more than once.
alter table public.rentals add column if not exists price_terms jsonb;

-- Every rental before this column existed was taken at £3.00 per started hour, £3.00 up front, rent capped at
-- £20.00 and a £20.00 non-return fee (the defaults, never changed in Netlify).
update public.rentals
set price_terms = '{"periodMinutes":60,"pricePerPeriodPence":300,"firstChargePence":300,"maxRentPence":2000,"nonReturnFeePence":2000}'::jsonb
where price_terms is null and staff_name is null;
