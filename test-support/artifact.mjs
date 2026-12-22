import { clinicalArtifactHash } from '../src/domain/clinical-artifact.mjs';

export function artifact(overrides = {}) {
  const base = {
    version: 5,
    source: 'care1960-scribe',
    status: 'ATTESTED',
    jobId: 'scribe-job-1',
    patient: {
      id: 'care1960-patient-1',
      firstName: 'Sample',
      lastName: 'Patient',
      dob: '1980-01-02',
      prognocisPatientId: 'ehr-patient-7'
    },
    encounter: {
      appointmentId: 'care1960-appointment-1',
      startTime: '2026-09-04T15:30:00.000Z',
      appointmentType: 'Follow Up',
      providerName: 'Dr Example',
      prognocisEncounterId: 'ehr-encounter-9'
    },
    attestation: {
      at: '2026-09-04T17:00:00.000Z',
      byId: 'provider-1'
    },
    sections: {
      chiefComplaint: 'Improving cough.',
      hpi: 'Patient reports an improving cough.',
      ros: 'Respiratory: cough. Constitutional: denies fever or chills.',
      physicalExamination: 'Mouth and throat normal. Lungs clear to auscultation.',
      assessment: 'Improving cough.',
      plan: 'Follow up as needed.'
    },
    diagnoses: []
  };
  const merged = { ...base, ...overrides };
  return { ...merged, artifactHash: clinicalArtifactHash(merged) };
}
