/**
 * The 28 unique "Live Feed" ER wait-time sources for Ontario.
 * (The other 127 hospitals only report via Ontario Health's quarterly
 * historical page, which isn't scraped here — see scrapeOntarioHealth.js
 * if you want that data too, on a weekly/monthly schedule instead.)
 *
 * parserType:
 *   'static'   -> page's HTML already contains the number; fetch + Cheerio works.
 *   'rendered' -> number is injected by JS after load; needs a headless browser.
 *   'unknown'  -> not yet verified. Treated as 'rendered' (safe default) until
 *                 you confirm it's static, since rendered-as-static just costs
 *                 a bit more compute, but static-treated-as-rendered silently
 *                 returns nothing.
 *
 * selector: a CSS selector (or small custom function) that isolates the
 * wait-time text once the page is loaded. Leave null until you've checked —
 * see README "Mapping a new site" for the 2-minute process.
 */

const SOURCES = [
  {
    id: 'william-osler',
    network: 'William Osler Health System',
    url: 'https://www.williamoslerhs.ca/areas-of-care/emergency-and-urgent-care/emergency-and-urgent-care-wait-times/',
    hospitals: ['Brampton Civic Hospital', 'Etobicoke General Hospital', 'Peel Memorial Centre - Urgent Care'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'uhn',
    network: 'University Health Network (UHN)',
    url: 'https://www.uhn.ca/PatientsFamilies/Visit_UHN/Emergency/Pages/ED_wait_times.aspx',
    hospitals: ['Toronto General Hospital', 'Toronto Western Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'sunnybrook',
    network: 'Sunnybrook Health Sciences Centre',
    url: 'https://sunnybrook.ca/ed-wait-times/',
    hospitals: ['Sunnybrook Health Sciences Centre'],
    // Confirmed: this is an AI-predicted number updated hourly by an automated
    // system, almost certainly injected client-side -> needs headless render.
    parserType: 'rendered',
    selector: null,
  },
  {
    id: 'trillium',
    network: 'Trillium Health Partners',
    url: 'https://www.thp.ca/patientservices/emergencycare',
    hospitals: ['Credit Valley Hospital', 'Mississauga Hospital', 'Queensway Health Centre - Urgent Care'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'lakeridge',
    network: 'Lakeridge Health',
    url: 'https://edwt.lh.ca/',
    hospitals: ['Ajax Pickering Hospital', 'Bowmanville Hospital', 'Oshawa Hospital', 'Port Perry Hospital'],
    // Dedicated subdomain just for wait times -> likely a dashboard widget (rendered).
    parserType: 'rendered',
    selector: null,
  },
  {
    id: 'halton-healthcare',
    network: 'Halton Healthcare',
    url: 'https://www.haltonhealthcare.on.ca/emergency-department',
    hospitals: ['Georgetown Hospital', 'Milton District Hospital', 'Oakville Trafalgar Memorial Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'oak-valley-markham',
    network: 'Oak Valley Health',
    url: 'https://www.oakvalleyhealth.ca/emergency-wait-times-at-markham-stouffville-hospital/',
    hospitals: ['Markham Stouffville Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'oak-valley-uxbridge',
    network: 'Oak Valley Health',
    url: 'https://www.oakvalleyhealth.ca/our-hospitals/uxbridge-hospital/',
    hospitals: ['Uxbridge Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'headwaters',
    network: 'Headwaters Health Care Centre',
    url: 'https://www.headwatershealth.ca/areas-of-care/emergency-care/emergency-wait-times/',
    hospitals: ['Headwaters Health Care Centre'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'sickkids',
    network: 'SickKids',
    url: 'https://www.sickkids.ca/en/emergency/emergency-department/',
    hospitals: ['The Hospital for Sick Children (SickKids)'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'hamilton-health-sciences',
    network: 'Hamilton Health Sciences',
    url: 'https://www.hamiltonemergencywaittimes.ca',
    hospitals: ['Hamilton General Hospital', 'Juravinski Hospital', "McMaster Children's Hospital", 'West Lincoln Memorial Hospital'],
    // Dedicated wait-time domain, one page serving 4 sites -> almost certainly rendered.
    parserType: 'rendered',
    selector: null,
  },
  {
    id: 'niagara-health',
    network: 'Niagara Health',
    url: 'https://www.niagarahealth.on.ca/site/emergency-and-urgent-care',
    hospitals: ['Marotta Family Hospital', 'Niagara Falls Hospital', 'Welland Hospital', 'Fort Erie Urgent Care Centre', 'Port Colborne Urgent Care Centre'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'brant-chs',
    network: 'Brant Community Healthcare System',
    url: 'https://www.bchsys.org/en/care-services/emergency.aspx',
    hospitals: ['Brantford General Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'lhsc-adult',
    network: 'London Health Sciences Centre (LHSC)',
    url: 'https://www.lhsc.on.ca/adult-ed/emergency-department-wait-times',
    hospitals: ['University Hospital', 'Victoria Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'lhsc-childrens',
    network: 'London Health Sciences Centre (LHSC)',
    url: 'https://www.lhsc.on.ca/childrens-hospital/emergency-department',
    hospitals: ["Children's Hospital at LHSC"],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'windsor-regional',
    network: 'Windsor Regional Hospital',
    url: 'https://www.wrh.on.ca/EmergencyWaitTimes',
    hospitals: ['Metropolitan Campus', 'Ouellette Campus'],
    // URL pattern strongly suggests a dedicated live-data page -> rendered.
    parserType: 'rendered',
    selector: null,
  },
  {
    id: 'wrhn',
    network: 'Waterloo Regional Health Network (WRHN)',
    url: 'https://www.wrhn.ca/emergency',
    hospitals: ['Midtown Campus (Grand River)', "Queen's Boulevard Campus (St. Mary's)"],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'ckha',
    network: 'Chatham-Kent Health Alliance',
    url: 'https://www.ckha.on.ca/emergency-department/',
    hospitals: ['Chatham Campus', 'Wallaceburg Site'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'bluewater-health',
    network: 'Bluewater Health',
    url: 'https://www.bluewaterhealth.ca/programs-services/emergency-services',
    hospitals: ['Sarnia Hospital', 'Charlotte Eleanor Englehart Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'erie-shores',
    network: 'Erie Shores HealthCare',
    url: 'https://www.erieshoreshealthcare.ca/waittimes',
    hospitals: ['Erie Shores HealthCare'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'rvh',
    network: 'Royal Victoria Regional Health Centre',
    url: 'https://www.rvh.on.ca/areas-of-care/emergency-care/',
    hospitals: ['Royal Victoria Regional Health Centre'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'ross-memorial',
    network: 'Ross Memorial Hospital',
    url: 'https://www.rmh.org/patient-care/emergency-department',
    hospitals: ['Ross Memorial Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'stevenson-memorial',
    network: 'Stevenson Memorial Hospital',
    url: 'https://www.stevensonhospital.ca/patients-visitors/emergency-department.html',
    hospitals: ['Stevenson Memorial Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'health-sciences-north',
    network: 'Health Sciences North',
    url: 'https://hsnsudbury.ca/en/Patients-and-Visitors/Emergency-Department',
    hospitals: ['Ramsey Lake Health Centre'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'sault-area',
    network: 'Sault Area Hospital',
    url: 'https://sah.on.ca/programs-services/emergency-department/',
    hospitals: ['Sault Area Hospital'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'north-bay-regional',
    network: 'North Bay Regional Health Centre',
    url: 'https://nbrhc.on.ca/patients-visitors/visiting-us/time-spent-in-the-emergency-department/',
    hospitals: ['North Bay Regional Health Centre'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'west-parry-sound',
    network: 'West Parry Sound Health Centre',
    url: 'https://www.wpshc.com/wpshc-wait-time-disclaimer/',
    hospitals: ['West Parry Sound Health Centre'],
    parserType: 'unknown',
    selector: null,
  },
  {
    id: 'blanche-river',
    network: 'Blanche River Health',
    url: 'https://erclock.blancheriverhealth.ca/',
    hospitals: ['Blanche River Health - Kirkland Lake & Englehart'],
    // Dedicated "erclock" subdomain -> almost certainly a live rendered widget.
    parserType: 'rendered',
    selector: null,
  },
];

module.exports = { SOURCES };
