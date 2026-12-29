import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it } from 'vitest'
import { MemoryReplay } from './MemoryReplay'

afterEach(cleanup)

it('compares all four simulated routes and keeps approval independent of reuse', () => {
  render(<MemoryRouter><MemoryReplay /></MemoryRouter>)
  const advance = () => fireEvent.click(screen.getByRole('button', { name: 'Next case' }))
  expect(screen.getByText('Fresh RCA')).toBeVisible()
  advance()
  expect(screen.getByText('Validated reuse')).toBeVisible()
  expect(screen.getByText('Simulated LLM calls')).toHaveTextContent('0')
  expect(screen.getByText(/previous approval never carries over/)).toBeVisible()
  advance()
  expect(screen.getByText('RAG-assisted RCA')).toBeVisible()
  expect(screen.getByText('Simulated LLM calls')).toHaveTextContent('1')
  advance()
  expect(screen.getByText('No match')).toBeVisible()
  expect(screen.getByText('Fresh RCA')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Restart comparison' }))
  expect(screen.getByRole('button', { name: 'First occurrence' })).toHaveAttribute('aria-current', 'step')
  expect(screen.getByRole('link', { name: 'Explore incident memory' })).toHaveAttribute('href', '/memory')
})
