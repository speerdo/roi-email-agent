/** Test fixture: a recycling form body as Web3Forms sends it. */
export function formBody(over: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    city: 'Kyle',
    state: 'Texas',
    form_elapsed_ms: '121775',
    help_type: 'Schedule pickup',
    devices: 'TVs/Monitors',
    name: 'Pat  Example',
    email: 'pat@example.com',
    phone: '5550100000',
    zip_code: '78640',
    message: 'A 70 inch tv not working',
    ...over,
  };
  return Object.entries(fields).map(([k, v]) => `${k}  : ${v}`).join('\n');
}
