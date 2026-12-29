import type { Page } from './api'

export interface Memory {
  id: string
  incidentId: string
  verifiedAt: string
  metric: string
  action: string
  threshold: number | null
  before: number | null
  after: number | null
  requests: number | null
  sources: string[]
  validation: string[]
  invalidated: boolean
  embedding: string
}

export interface MemoryPage extends Page<Memory> {
  stats: Record<'active' | 'invalidated' | 'exact' | 'similar' | 'none' | 'avoided', number>
}

export interface Candidate {
  id: string
  score: number | null
  cosine: number | null
  lexical: number | null
  fingerprint: boolean
  rejection: string | null
  reuseRejection?: string | null
  classification: string | null
}

export interface Search {
  id: string
  createdAt: string
  classification: string
  reason: string | null
  vectorStatus: string
  mode: string | null
  memoryId: string | null
  candidates: Candidate[]
}
