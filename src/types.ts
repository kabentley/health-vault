export type TabId = "overview" | "labs" | "vitals" | "documents" | "timeline" | "prep";

export interface LatestVitalSample {
  metric: string;
  day: string;
  unit: string | null;
  val_avg: number | null;
  val_min: number | null;
  val_max: number | null;
  val_sum: number | null;
}

export interface OverviewResponse {
  dbPath: string;
  counts: {
    documents: number;
    lab_results: number;
    distinct_biomarkers: number;
    abnormal_labs: number;
    events: number;
    ecg_count: number;
    medications: number;
    immunizations: number;
    workouts: number;
    apple_health_metrics: number;
  };
  latestVitals: {
    restingHeartRate: LatestVitalSample | null;
    hrv: LatestVitalSample | null;
    bodyMass: LatestVitalSample | null;
    vo2Max: LatestVitalSample | null;
    sleepHours: LatestVitalSample | null;
    bloodPressure90d: {
      avg_sys: number | null;
      avg_dia: number | null;
      days: number;
      last_day: string | null;
    } | null;
  };
  recentAbnormals: Array<{
    id: number;
    test_date: string | null;
    canonical_name: string;
    value_text: string | null;
    unit: string | null;
    ref_text: string | null;
    flag: string | null;
    source_system: string;
    document_id: number | null;
    filename: string | null;
  }>;
  recentClinicalDocs: Array<{
    id: number;
    doc_date: string | null;
    doc_type: string;
    provider: string | null;
    facility: string | null;
    filename: string;
    page_count: number;
    summary: string | null;
  }>;
  docBreakdown: Array<{ category: string; count: number }>;
}

export interface BiomarkerSummary {
  canonical_name: string;
  count: number;
  min_date: string | null;
  max_date: string | null;
  has_abnormal: boolean;
  latest_date: string | null;
  latest_value: string | null;
  latest_unit: string | null;
  latest_flag: string | null;
  latest_ref: string | null;
}

export interface LabRow {
  id: number;
  test_date: string | null;
  canonical_name: string;
  raw_name: string;
  value_num: number | null;
  value_text: string | null;
  unit: string | null;
  ref_low: number | null;
  ref_high: number | null;
  ref_text: string | null;
  flag: string | null;
  loinc_code: string | null;
  source_system: string;
  document_id: number | null;
  page_num: number | null;
  notes: string | null;
  filename: string | null;
}

export interface VitalMetricMeta {
  metric: string;
  days: number;
  min_day: string;
  max_day: string;
  unit: string | null;
  is_cumulative: boolean;
  latest_day: string | null;
  latest_value: number | null;
}

export interface VitalsSeriesResponse {
  metric: string;
  unit: string | null;
  granularity: "day" | "week" | "month";
  is_cumulative: boolean;
  stats: Record<string, number | string | null>;
  points: Array<Record<string, number | string | null>>;
}

export interface WorkoutsResponse {
  summary: {
    count: number;
    total_miles: number | null;
    total_hours: number | null;
    total_calories: number | null;
  };
  rows: Array<{
    id: number;
    workout_date: string;
    activity_type: string;
    duration_min: number | null;
    distance_miles: number | null;
    calories: number | null;
    avg_hr: number | null;
    source_system: string;
  }>;
  activities: Array<{ activity_type: string; count: number }>;
  years: string[];
}

export interface DocumentListItem {
  id: number;
  doc_date: string | null;
  category: string;
  doc_type: string;
  provider: string | null;
  facility: string | null;
  filename: string;
  file_ext: string;
  page_count: number;
  extraction_status: string;
  summary: string | null;
  match_snippet: string | null;
}

export interface DocumentDetailResponse {
  doc: DocumentListItem & {
    source_path: string;
    source_origin: string;
    date_source: string | null;
    ocr_char_count: number;
    extracted_text: string | null;
  };
  labs: Array<{
    id: number;
    test_date: string | null;
    canonical_name: string;
    raw_name: string;
    value_text: string | null;
    unit: string | null;
    ref_text: string | null;
    flag: string | null;
    page_num: number | null;
  }>;
  events: Array<{
    id: number;
    event_date: string | null;
    category: string;
    title: string;
    findings: string | null;
  }>;
}

export interface TimelineResponse {
  events: Array<{
    id: number;
    event_date: string | null;
    category: string;
    title: string;
    provider: string | null;
    facility: string | null;
    findings: string | null;
    document_id: number | null;
    filename: string | null;
  }>;
  categories: Array<{ category: string; count: number }>;
  medications: Array<{
    id: number;
    name: string;
    dosage: string | null;
    status: string | null;
    start_date: string | null;
    prescriber: string | null;
    source_system: string;
    document_id: number | null;
    filename: string | null;
  }>;
  immunizations: Array<{
    id: number;
    vaccine_name: string;
    admin_date: string | null;
    source_system: string;
  }>;
}

export interface DoctorPrepResponse {
  generatedAt: string;
  vitalsSnapshot: {
    bloodPressure90d: {
      avg_sys: number | null;
      avg_dia: number | null;
      min_sys: number | null;
      max_sys: number | null;
      min_dia: number | null;
      max_dia: number | null;
      days: number;
      last_day: string | null;
    } | null;
    restingHeartRate: { day: string; unit: string | null; val_avg: number | null } | null;
    hrv: { day: string; unit: string | null; val_avg: number | null } | null;
    bodyMass: { day: string; unit: string | null; val_avg: number | null } | null;
    weight1yDelta: number | null;
    vo2Max: { day: string; unit: string | null; val_avg: number | null } | null;
    sleep30d: { avg_hours: number | null; days: number; last_day: string | null } | null;
  };
  keyLabMatrix: Array<{
    canonical_name: string;
    readings: Array<{
      test_date: string | null;
      value_text: string | null;
      unit: string | null;
      ref_text: string | null;
      flag: string | null;
      source_system: string;
    }>;
  }>;
  recentAbnormals: Array<{
    test_date: string | null;
    canonical_name: string;
    value_text: string | null;
    unit: string | null;
    ref_text: string | null;
    flag: string | null;
    source_system: string;
  }>;
  recentClinicalEvents: Array<{
    id: number;
    event_date: string | null;
    category: string;
    title: string;
    provider: string | null;
    findings: string | null;
    document_id: number | null;
  }>;
  ecgSummary: {
    total: number;
    min_date: string | null;
    max_date: string | null;
    byClass: Array<{ title: string; count: number }>;
  };
  medications: Array<{
    name: string;
    dosage: string | null;
    status: string | null;
    latest_date: string | null;
  }>;
  immunizations: Array<{
    vaccine_name: string;
    admin_date: string | null;
  }>;
}
