import './shapes.js';

/**
 * The sheets a company starts with, in the order they are filled in, and what is said about each: its name in the
 * workbook, what goes on it, what to write in each column, an example row, and the names other companies' sheets use
 * for the same column. Any other master can have a sheet too; it goes by its own name and labels.
 */

export interface SheetGuide {
  master: string;
  sheet: string;
  about: string;
  /** Columns in the order to ask for them; the rest follow. */
  first: string[];
  /** Rarely filled: left out of an empty workbook unless the company requires them, still read from any sheet. */
  rare: string[];
  hints: Record<string, string>;
  example: Record<string, string | number | { date: string }>;
  /** Other names for the column, as companies write them. */
  synonyms: Record<string, string[]>;
  /** Other names for the sheet itself. */
  called: string[];
}

const RARE = ['status', 'validFrom', 'validTo', 'branchIds', 'tags', 'description'];
const PLATE = ['reg', 'reg no', 'reg number', 'registration', 'registration no', 'number plate', 'plate', 'plate no', 'licence plate', 'license plate'];
const CODE_HINT = 'Your own number for it, if you have one. Empty: one is made for you.';
const OWNER = 'Only for a hired or leased one: who it belongs to, from Customers and partners.';

export const GUIDES: SheetGuide[] = [
  {
    master: 'parties', sheet: 'Customers and partners',
    about: 'Every company or person you deal with: customers, those who load and receive the goods, suppliers, hired transporters, clearing agents. One row each.',
    first: ['name', 'roles', '$contactName', '$contactPhone', '$contactEmail', '$street', '$town', 'taxId', 'countryId', 'paymentTermsDays', 'creditLimit', 'currencyId', 'code', 'tradingName', 'registrationNumber', 'notes'],
    rare: RARE,
    hints: {
      name: 'As it should appear on invoices.', roles: 'What they are to you. Put ; between several: Customer; Consignee',
      $contactPhone: 'With the country code, like +260 977 123456.', $town: 'Choose from the list. A town that isn\'t there goes on the Towns sheet.', taxId: 'TPIN, VAT or TIN number.', countryId: 'The country that gave the tax number. Empty: your own.',
      paymentTermsDays: 'How many days they have to pay.', creditLimit: 'The most they may owe you, like 250000 ZMW.', currencyId: 'The currency you bill them in. Empty: your own.', code: CODE_HINT,
    },
    example: { name: 'Copperbelt Cement Ltd', roles: 'Customer; Consignor', $contactName: 'Mary Phiri', $contactPhone: '+260 977 000001', $contactEmail: 'accounts@example.com', $street: 'Plot 12, Industrial Road', $town: 'Ndola', taxId: '1000000001', paymentTermsDays: 30, creditLimit: '250000 ZMW', code: 'CCL' },
    synonyms: {
      name: ['customer', 'customer name', 'company', 'company name', 'client', 'client name', 'party', 'supplier', 'supplier name', 'partner', 'debtor', 'account name'], roles: ['type', 'category', 'role', 'kind'],
      $contactName: ['contact', 'contact name', 'attention', 'attn'], $contactPhone: ['phone', 'phone no', 'phone number', 'telephone', 'tel', 'tel no', 'mobile', 'mobile no', 'cell', 'cell no', 'cellphone', 'contact number', 'contact no'],
      $contactEmail: ['email', 'e-mail', 'mail', 'email address'], $street: ['address', 'physical address', 'postal address', 'address 1'], $town: ['city', 'location', 'town/city'],
      taxId: ['tpin', 'tin', 'vat no', 'vat number', 'tax no', 'tax number', 'pin'], paymentTermsDays: ['terms', 'credit days', 'payment terms', 'credit period'], creditLimit: ['limit', 'credit'],
      code: ['customer code', 'account', 'account no', 'account code', 'customer no', 'short name'], tradingName: ['trading as', 't/a'], registrationNumber: ['reg no', 'company registration', 'pacra no'],
    },
    called: ['customers', 'customer', 'clients', 'client list', 'customer list', 'suppliers', 'partners', 'parties', 'debtors'],
  },
  {
    master: 'cities', sheet: 'Towns',
    about: 'Only the towns you work in that the Town lists on the other sheets don\'t have yet. Skip it if yours are all there.',
    first: ['name', 'provinceId', '$country', 'code', 'location.lat', 'location.lng'],
    rare: RARE,
    hints: {
      name: 'The town or city.', provinceId: 'The province, state or region it is in. A new one is added for you.', $country: 'Empty: your own country.', code: CODE_HINT,
      'location.lat': 'From a map, like -12.9587. Can stay empty.', 'location.lng': 'From a map, like 28.6366. Can stay empty.',
    },
    example: { name: 'Kasama', provinceId: 'Northern', $country: 'Zambia' },
    synonyms: { name: ['town', 'city', 'town name', 'city name'], provinceId: ['region', 'state', 'county', 'district'] },
    called: ['cities', 'towns and cities', 'town list'],
  },
  {
    master: 'places', sheet: 'Places',
    about: 'Where your trucks load, offload, stop and park: depots, mines, plants, customer sites, borders, your own yard.',
    first: ['name', 'type', 'cityId', 'address.line1', 'contactName', 'contactPhone', 'ownerPartyId', 'openingHours', 'location.lat', 'location.lng', 'code', 'notes'],
    rare: [...RARE, 'address.line2', 'address.cityId', 'address.postalCode', 'geofenceRadiusM'],
    hints: {
      name: 'The name your people use for it. Routes use this same name.', type: 'What kind of place it is.', cityId: 'Choose from the list. A town that isn\'t there goes on the Towns sheet.', ownerPartyId: 'Whose place it is, from Customers and partners.',
      'location.lat': 'From a map, like -12.9587. Needed only for arrival alerts.', 'location.lng': 'From a map, like 28.6366.', code: CODE_HINT,
    },
    example: { name: 'Ndola cement plant', type: 'Plant', cityId: 'Ndola', contactName: 'Gate office', contactPhone: '+260 977 000002', ownerPartyId: 'Copperbelt Cement Ltd', openingHours: 'Mon to Sat, 06:00 to 18:00', code: 'NDL-PLANT' },
    synonyms: { name: ['place', 'location', 'site', 'site name', 'depot', 'loading point', 'place name', 'destination'], type: ['kind', 'category', 'place type'], cityId: ['city', 'town/city'], 'address.line1': ['address'], contactName: ['contact', 'contact person'], contactPhone: ['phone', 'tel', 'telephone'], ownerPartyId: ['owner', 'customer'], 'location.lat': ['lat'], 'location.lng': ['lng', 'long', 'lon'] },
    called: ['locations', 'sites', 'depots', 'loading points', 'destinations'],
  },
  {
    master: 'products', sheet: 'Goods',
    about: 'What you carry: diesel, cement, copper, maize.',
    first: ['name', 'groupId', 'unitId', 'packaging', 'densityKgPerL', 'volumeCorrected', 'referenceTemperatureC', 'shortageAllowancePercent', 'shortagePricePerUnit', 'hazard.unNumber', 'hazard.unClass', 'hazard.packingGroup', 'allowedTrailerTypeIds', 'code', 'notes'],
    rare: RARE,
    hints: {
      groupId: 'Goods of one kind, like Fuel or Building materials. A new name is added for you.', unitId: 'What you count it in: tonnes, litres, bags.', densityKgPerL: 'Liquids only, like 0.835.',
      volumeCorrected: 'Yes for fuel you invoice in litres at 15 or 20 °C. Then fill in the density and the temperature too.', referenceTemperatureC: '15 or 20.',
      shortageAllowancePercent: 'How much may be lost on the way before anyone pays for it: 0.5 is half a percent.', shortagePricePerUnit: 'What one missing unit costs, like 25 ZMW.', allowedTrailerTypeIds: 'Empty: any trailer. Put ; between several.', code: CODE_HINT,
    },
    example: { name: 'Cement in bags', groupId: 'Building materials', unitId: 'Tonne', packaging: 'Bags', shortageAllowancePercent: 0.5, shortagePricePerUnit: '2500 ZMW', code: 'CEMENT' },
    synonyms: { name: ['product', 'product name', 'cargo', 'commodity', 'goods', 'item', 'material'], groupId: ['group', 'category', 'product group', 'type'], unitId: ['uom', 'unit of measure', 'units', 'measure'], densityKgPerL: ['density', 'sg', 'specific gravity'], shortageAllowancePercent: ['allowance', 'shortage allowance', 'tolerance'] },
    called: ['products', 'cargo', 'commodities', 'items'],
  },
  {
    master: 'vehicles', sheet: 'Trucks',
    about: 'Each truck or horse you run, with its plate. Trailers have their own sheet.',
    first: ['registrationNumber', 'code', 'makeId', 'modelId', 'vehicleTypeId', 'year', 'ownership', 'ownerPartyId', 'odometerKm', 'fuelTypeId', 'tankCapacityL', 'kmPerLLoaded', 'kmPerLEmpty', 'vin', 'engineNumber', 'colour', 'tareKg', 'payloadKg', 'homeBranchId', 'registrationDate', 'fuelCardNumber', 'gpsVendor', 'gpsDeviceId', 'notes'],
    rare: [...RARE, 'engineHours', 'operationalStatus', 'financierPartyId', 'dealerPartyId', 'purchase.date', 'purchase.amount', 'sale.date', 'sale.amount'],
    hints: {
      registrationNumber: 'The number plate, like ALC 4821.', code: 'Your fleet number for it, like T001. Empty: made from the plate.', makeId: 'Scania, Volvo, Howo. A new name is added for you.', modelId: 'Like R460. A new name is added for you.', vehicleTypeId: 'Prime mover (horse), rigid, tipper.',
      ownership: 'Empty: your own.', ownerPartyId: OWNER, odometerKm: 'The km on the clock today.', kmPerLLoaded: 'Km it does on one litre with a load, like 1.9.', kmPerLEmpty: 'Km on one litre empty, like 3.1.', vin: 'The chassis number on the registration book.', tareKg: 'Its own weight, empty.', payloadKg: 'The most it may carry.',
    },
    example: { registrationNumber: 'ABC 1234', code: 'T001', makeId: 'Scania', modelId: 'R460', vehicleTypeId: 'Prime mover (horse)', year: 2019, ownership: 'Own', odometerKm: 412500, fuelTypeId: 'Diesel', tankCapacityL: 800, kmPerLLoaded: 1.9, kmPerLEmpty: 3.1, vin: 'YS2R4X20005399401', colour: 'White' },
    synonyms: {
      registrationNumber: [...PLATE, 'truck reg', 'truck number', 'vehicle reg', 'horse reg', 'vehicle no', 'truck no', 'vehicle number'], code: ['fleet no', 'fleet number', 'unit no', 'unit number', 'truck code'], makeId: ['manufacturer', 'brand'], vehicleTypeId: ['type', 'body type', 'truck type', 'category'],
      year: ['yom', 'year of manufacture', 'year of manuf', 'yr of manuf', 'yr', 'year made', 'model year'], odometerKm: ['odometer', 'mileage', 'km', 'current km', 'odo'], vin: ['chassis', 'chassis no', 'chassis number', 'vin no', 'chassis/vin'], engineNumber: ['engine no', 'engine'], tankCapacityL: ['tank', 'tank size', 'fuel tank'], fuelTypeId: ['fuel'],
      kmPerLLoaded: ['consumption loaded', 'km/l loaded'], kmPerLEmpty: ['consumption empty', 'km/l empty'], ownerPartyId: ['owner'], homeBranchId: ['branch', 'depot'], colour: ['color'], tareKg: ['tare', 'tare weight'], payloadKg: ['payload', 'capacity'],
    },
    called: ['vehicles', 'truck list', 'fleet', 'horses', 'fleet list', 'trucks and horses'],
  },
  {
    master: 'trailers', sheet: 'Trailers',
    about: 'Each trailer or tank, with its plate and what it holds. A truck with a fixed body needs no row here.',
    first: ['registrationNumber', 'code', 'trailerTypeId', 'capacityKg', 'capacityL', '$compartments', 'make', 'model', 'year', 'axles', 'ownership', 'ownerPartyId', 'tareKg', 'chassisNumber', 'homeBranchId', 'notes'],
    rare: [...RARE, 'operationalStatus'],
    hints: {
      registrationNumber: 'The number plate.', code: 'Your own number for it, like TR01. Empty: made from the plate.', trailerTypeId: 'Flatbed, tautliner, side tipper, fuel tanker.', capacityKg: 'The most it carries, like 30000. Give this or the litres.', capacityL: 'Tanks only.',
      $compartments: 'Tankers: the litres of each compartment, first to last, with ; between them: 9000; 9000; 8000', ownership: 'Empty: your own.', ownerPartyId: OWNER,
    },
    example: { registrationNumber: 'ABC 5678 T', code: 'TR01', trailerTypeId: 'Fuel tanker', capacityL: 36000, $compartments: '12000; 12000; 12000', make: 'Afrit', year: 2018, axles: 3, ownership: 'Own' },
    synonyms: { registrationNumber: [...PLATE, 'trailer reg', 'trailer no', 'trailer number'], code: ['fleet no', 'fleet number', 'unit no', 'trailer code'], trailerTypeId: ['type', 'body type', 'category'], capacityKg: ['capacity', 'payload', 'load capacity'], capacityL: ['litres', 'volume', 'capacity litres', 'tank capacity'], chassisNumber: ['chassis', 'chassis no', 'vin'], make: ['manufacturer', 'brand'], year: ['yom', 'year of manufacture', 'year of manuf', 'yr of manuf', 'yr', 'year made'], axles: ['no of axles', 'number of axles'], ownerPartyId: ['owner'], homeBranchId: ['branch', 'depot'] },
    called: ['trailer list', 'tankers', 'tanks'],
  },
  {
    master: 'drivers', sheet: 'Drivers',
    about: 'Each driver, with the phone number they use. The app writes to them on that number.',
    first: ['firstName', 'lastName', 'phone', 'whatsapp', 'licence.number', 'licence.classIds', 'licence.expiryDate', 'licence.issueDate', 'nationalId.number', 'nationalId.countryId', 'passport.number', 'passport.expiryDate', 'medicalExpiryDate', 'dateOfBirth', 'joinedOn', 'employmentType', 'assignedVehicleId', 'homeBranchId', 'openingBalance', 'emergencyContact.name', 'emergencyContact.phone', 'emergencyContact.relation', 'code', 'notes'],
    rare: [...RARE, '$fullName', 'photoUrl', 'maritalStatus', 'religion', 'bloodGroup', 'nationalId.typeKey', 'passport.countryId', 'passport.issueDate', 'landmark', 'licence.issuingAuthority', 'licence.issuedByCountryId', 'professionalPermit.number', 'professionalPermit.expiryDate', 'qualification', 'experienceYears', 'experienceDetails', 'emergencyContact.address', 'fleetManagerUserId', 'blacklisted', 'blacklistReason', 'address.line1', 'address.line2', 'address.cityId', 'address.postalCode', 'email', 'payout.method', 'payout.provider', 'payout.accountName', 'payout.accountNumber', 'taxIds.tpin', 'taxIds.napsa', 'taxIds.nhima'],
    hints: {
      phone: 'With the country code, like +260 977 123456. Each driver needs their own.', whatsapp: 'Only when it is another number.', 'licence.expiryDate': 'Needed with the licence number. You are reminded before it runs out.', 'licence.classIds': 'Put ; between several.',
      'nationalId.countryId': 'Empty: your own country.', assignedVehicleId: 'The plate or fleet number of the truck they usually drive, if they keep one.', openingBalance: 'Money the driver holds or owes today, like 1500 ZMW.', code: CODE_HINT,
    },
    example: { firstName: 'John', lastName: 'Banda', phone: '+260 977 000003', 'licence.number': 'DL000001', 'licence.expiryDate': { date: '2028-06-30' }, 'nationalId.number': '000001/10/1', joinedOn: { date: '2021-03-01' }, assignedVehicleId: 'ABC 1234', 'emergencyContact.name': 'Grace Banda', 'emergencyContact.phone': '+260 977 000004', 'emergencyContact.relation': 'Wife', code: 'D001' },
    synonyms: {
      $fullName: ['name', 'driver', 'driver name', 'names', 'full names', 'drivers name'], firstName: ['first names', 'given name', 'forename'], lastName: ['surname', 'family name'], phone: ['phone no', 'phone number', 'mobile', 'mobile no', 'mobile number', 'cell', 'cell no', 'cellphone', 'telephone', 'tel', 'contact', 'contact no', 'contact number'],
      'licence.number': ['licence', 'license', 'licence no', 'license no', 'license number', 'driving licence', 'dl no', 'drivers licence', 'driving licence no'], 'licence.expiryDate': ['licence expiry', 'license expiry', 'licence expiry date', 'license expiry date', 'dl expiry', 'licence valid until'], 'licence.classIds': ['class', 'licence class', 'license class'],
      'nationalId.number': ['nrc', 'nrc no', 'nrc number', 'id no', 'id number', 'national id', 'omang'], 'passport.number': ['passport', 'passport no'], 'passport.expiryDate': ['passport expiry'], medicalExpiryDate: ['medical', 'medical expiry'], dateOfBirth: ['dob', 'birth date', 'birthday'], joinedOn: ['date joined', 'date of employment', 'start date', 'employment date', 'date engaged'],
      assignedVehicleId: ['truck', 'vehicle', 'horse', 'truck no', 'truck reg', 'assigned truck'], homeBranchId: ['branch', 'depot'], code: ['employee no', 'employee number', 'staff no', 'driver code', 'man no', 'emp no'], 'emergencyContact.name': ['next of kin'], 'emergencyContact.phone': ['next of kin phone', 'next of kin contact'],
    },
    called: ['driver list', 'staff', 'employees'],
  },
  {
    master: 'routes', sheet: 'Routes',
    about: 'The journeys you run often: where it loads, where it offloads and how far. Use the names from Places.',
    first: ['$from', '$to', '$km', '$via', '$start', '$startKm', '$end', '$endKm', 'standardDays', 'fuelBudgetL', 'cashBudget', 'name', 'code', 'notes'],
    rare: RARE,
    hints: {
      $from: 'A place from the Places sheet.', $to: 'A place from the Places sheet.', $km: 'Km from loading to offloading, by road.', $via: 'Borders and stops in order, each with the km from the stop before: Nakonde 934; Mbeya 110',
      $start: 'Empty: the truck starts where it loads.', $startKm: 'Only when it starts somewhere else.', $end: 'Empty: the truck ends where it offloads. Your yard, if it comes back.', $endKm: 'Only when it ends somewhere else.',
      standardDays: 'How many days the whole trip takes.', fuelBudgetL: 'Litres of fuel for the whole trip.', cashBudget: 'Road money for the whole trip, like 4500 ZMW.', name: 'Empty: made from the two places.', code: CODE_HINT,
    },
    example: { $from: 'Ndola cement plant', $to: 'Lusaka warehouse', $km: 325, $via: 'Kabwe 185', $end: 'Ndola yard', $endKm: 330, standardDays: 2, fuelBudgetL: 340, cashBudget: '1200 ZMW', code: 'NDL-LUN' },
    synonyms: { $from: ['from', 'origin', 'loading', 'loading point', 'loading place', 'start'], $to: ['to', 'destination', 'offloading', 'offloading point', 'delivery point', 'end'], $km: ['km', 'kms', 'distance', 'kilometres', 'mileage'], $via: ['via', 'stops', 'borders'], standardDays: ['days', 'transit days', 'transit time'], fuelBudgetL: ['fuel', 'litres', 'fuel litres', 'fuel allocation'], cashBudget: ['cash', 'road money', 'trip money', 'allowance'], name: ['route', 'route name'] },
    called: ['route list', 'distances', 'lanes'],
  },
  {
    master: 'rate-contracts', sheet: 'Rate contracts',
    about: 'What a customer pays you under a signed contract, one row for each route and product. Repeat the contract number on every row of the same contract.',
    first: ['code', 'customerId', 'lines.routeId', 'lines.productId', 'lines.basis', 'lines.price', 'currencyId', 'lines.chargeOn', 'validFrom', 'validTo', 'signedOn', 'name', 'notes'],
    rare: ['status', 'branchIds', 'tags', 'description'],
    hints: {
      code: 'As on the contract. The same number on several rows makes one contract.', customerId: 'From Customers and partners.', 'lines.routeId': 'The name or code from Routes.', 'lines.productId': 'From Goods.', 'lines.basis': 'What the price is for.', 'lines.price': 'Just the amount, like 1150.',
      currencyId: 'Empty: your own currency.', 'lines.chargeOn': 'Whether the customer pays for what was loaded or what arrived.', validFrom: 'The first day of the contract.', validTo: 'Empty while it runs.', name: 'Empty: made from the customer.',
    },
    example: { code: 'CCL-2026-01', customerId: 'Copperbelt Cement Ltd', 'lines.routeId': 'Ndola cement plant to Lusaka warehouse', 'lines.productId': 'Cement in bags', 'lines.basis': 'Per tonne', 'lines.price': 1150, currencyId: 'ZMW', 'lines.chargeOn': 'Delivered (offloaded)', validFrom: { date: '2026-01-01' } },
    synonyms: { code: ['contract', 'contract no', 'contract number', 'reference'], customerId: ['client', 'customer name', 'client name'], 'lines.routeId': ['route name', 'lane'], 'lines.productId': ['goods', 'cargo', 'commodity', 'product name'], 'lines.basis': ['basis', 'per', 'unit', 'rate basis', 'charged per'], 'lines.price': ['rate', 'amount', 'freight rate', 'tariff'], validFrom: ['start date', 'valid from', 'effective date', 'start'], validTo: ['end date', 'valid to', 'expiry', 'expiry date', 'end'], 'lines.chargeOn': ['quantity'] },
    called: ['contracts', 'rates', 'tariffs', 'price list', 'customer rates'],
  },
];
export const guideOf = (master: string) => GUIDES.find((g) => g.master === master);
