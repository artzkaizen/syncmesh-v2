import { setup } from "rivetkit";
import { clinicDay } from "./actors/clinic-day";
import { patientChart } from "./actors/patient-chart";

export const registry = setup({ use: { patientChart, clinicDay } });
