import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { Summary } from './Incidents'

const day = (s: string) =>
  new Date(s + 'T00:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })

export default function ActivityChart({ data }: { data: Summary }) {
  return (
    <ResponsiveContainer width="100%" height={208}>
      <AreaChart data={data.activity} margin={{ top: 8, right: 14, bottom: 0, left: -16 }}>
        <defs>
          <linearGradient id="wash" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.2} />
            <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="4 4" />
        <XAxis
          tick={{ fill: 'var(--muted-foreground)' }}
          dataKey="date"
          tickFormatter={day}
          tickMargin={8}
          minTickGap={16}
          tickLine={false}
          axisLine={false}
        />
        <YAxis allowDecimals={false} tickLine={false} axisLine={false} tickMargin={8}
          tick={{ fill: 'var(--muted-foreground)' }} />
        <Tooltip
          contentStyle={{
            background: 'var(--card)',
            border: '1px solid var(--border)',
            borderRadius: 8,
          }}
        />
        <Area
          dataKey="started"
          name="Started"
          stroke="var(--primary)"
          fill="url(#wash)"
          strokeWidth={2.5}
          isAnimationActive={false}
        />
        <Area
          dataKey="resolved"
          name="Resolved"
          stroke="#8b83eb"
          strokeDasharray="5 4"
          fill="none"
          strokeWidth={2}
          isAnimationActive={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}
