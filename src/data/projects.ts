// Project examples, used by /projects/ and by the city and county pages. No client names or addresses.

export interface Project {
  title: string;
  city: string;
  img: string;
  badge: string;
  copy: string;
}

export const projects: Record<string, Project[]> = {
  commercial: [
    {
      title: "Multi-Suite Commercial Complex",
      city: "Stockton, CA",
      img: "/images/floor-plans/stockton-commercial.jpg",
      badge: "Commercial",
      copy: 'Existing-conditions first-floor as-built for a 5-suite commercial complex totaling roughly <strong>29,000 SF</strong> (suites of 10,486 / 8,834 / 4,390 / 3,197 / 2,454 SF). Delivered as a single coordinated CAD set for the owner&rsquo;s leasing and TI workflow.',
    },
    {
      title: "Healthcare / Outpatient Clinic",
      city: "Costa Mesa, CA",
      img: "/images/floor-plans/costa-mesa-office.jpg",
      badge: "Commercial · Healthcare",
      copy: 'Existing-conditions floor plan for a ~10,000 SF outpatient medical facility, multiple <strong>operating rooms, exam rooms, labs, patient area, reception, lockers, server room</strong>, and accessible restrooms. Dimensioned and CAD-ready for renovation planning.',
    },
    {
      title: "Restaurant Tenant Improvement",
      city: "Seal Beach, CA",
      img: "/images/floor-plans/seal-beach-restaurant.jpg",
      badge: "Commercial",
      copy: '1,863 SF existing-conditions floor plan with proposed kitchen + retail seating layout. Full equipment plan including walk-in refrigerator, freezer, hood, gas stove, and prep barricade. Delivered CAD-ready for permitting.',
    },
  ],
  residential: [
    {
      title: "Luxury Estate Floor Plan",
      city: "Laguna Hills, CA",
      img: "/images/floor-plans/laguna-hills-estate.jpg",
      badge: "Residential",
      copy: 'Full existing-conditions floor plan of a luxury single-family estate. Multi-room residence dimensioned for renovation design, bedrooms, baths, kitchen, living spaces, documented from a single on-site visit.',
    },
    {
      title: "Coastal Duplex Remodel",
      city: "Corona Del Mar, CA",
      img: "/images/floor-plans/corona-del-mar-duplex.jpg",
      badge: "Residential",
      copy: '2,954 SF existing-conditions floor plan for a 2-story R-3 residential duplex receiving a kitchen and bathroom remodel. Includes detailed kitchen layout callout. Delivered for permit submittal with code-compliant scope of work documentation.',
    },
    {
      title: "Mid-City Single-Family Home",
      city: "Los Angeles, CA",
      img: "/images/floor-plans/la-mid-city-residence.jpg",
      badge: "Residential",
      copy: '2,600 SF first-floor existing-conditions plan for a Mid-City Los Angeles single-family home, bedrooms, bathrooms, kitchen, dining room, living room, foyer, bar area, fireplace, and carport. Dimensioned for renovation design.',
    },
  ],
  industrial: [
    {
      title: "Industrial Warehouse",
      city: "Placentia, CA",
      img: "/images/floor-plans/placentia-warehouse.jpg",
      badge: "Industrial",
      copy: 'Full existing-conditions floor plan for a multi-bay industrial property, <strong>156&prime; wide</strong> with repeating 24&prime; structural bays and <strong>15&prime;-4&Prime; clear ceiling height</strong>. Mixed warehouse + office layout documented in a single visit.',
    },
    {
      title: "Light Industrial Flex Space",
      city: "Laguna Hills, CA",
      img: "/images/floor-plans/laguna-hills-flex.jpg",
      badge: "Industrial",
      copy: '4,962 SF flex floor plan, 3,828 SF warehouse with <strong>16&prime;-6&Prime; clear height</strong>, two 12&prime;&times;12&prime; dock doors, plus 1,134 SF office and restrooms. Captured in one visit, delivered for tenant improvement scoping.',
    },
    {
      title: "Multi-Unit Commerce Center",
      city: "Laguna Hills, CA",
      img: "/images/floor-plans/commerce-center-multi.jpg",
      badge: "Industrial",
      copy: 'Floor plan documentation across multiple flex/industrial units within a single commerce center property. Per-unit dimensioned drawings delivered to support the owner&rsquo;s leasing and tenant onboarding workflow.',
    },
  ],
};

const all = Object.values(projects).flat();
const pick = (...keys: string[]) => keys.map((k) => all.find((p) => `${p.title}, ${p.city}`.startsWith(k))).filter(Boolean) as Project[];

const laCity = pick('Mid-City Single-Family Home');
const costaMesa = pick('Healthcare / Outpatient Clinic');
const sealBeach = pick('Restaurant Tenant Improvement');
const coronaDelMar = pick('Coastal Duplex Remodel');
const placentia = pick('Industrial Warehouse');
const lagunaHills = pick('Luxury Estate Floor Plan', 'Light Industrial Flex Space', 'Multi-Unit Commerce Center');

// Real projects in or near each location, by page slug. Pages not listed show no examples.
export const LOCAL_PROJECTS: Record<string, Project[]> = {
  'los-angeles': laCity,
  'santa-monica': laCity,
  'orange-county': [...costaMesa, ...sealBeach, ...placentia],
  orange: [...costaMesa, ...sealBeach, ...placentia],
  'costa-mesa': [...costaMesa, ...coronaDelMar],
  'newport-beach': [...coronaDelMar, ...costaMesa],
  'huntington-beach': [...sealBeach, ...costaMesa],
  'long-beach': sealBeach,
  anaheim: placentia,
  irvine: lagunaHills,
  'santa-ana': costaMesa,
};
