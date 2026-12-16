import { CompanyData } from "../companyData/CompanyData";
import { ownCompany } from "../companyData/source";

/** Company data, in Masters: everything a company starts with, in and out with one Excel file. */
export const CompanyDataPage = () => <CompanyData source={ownCompany} />;
