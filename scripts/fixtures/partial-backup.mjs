// Preloaded only in the backup test process. All responses are local.
process.env.META_ADS_ACCOUNT_ID = '1';
process.env.META_ADS_ACCESS_TOKEN = 'test';
globalThis.fetch = async (url) => {
  const edge = url.pathname.split('/').at(-1);
  const status = url.searchParams.get('effective_status');
  if (edge === 'act_1') return Response.json({ id: 'act_1' });
  if (edge === 'campaigns') {
    if (status === '["ARCHIVED"]') return Response.json({ error: { message: 'Unavailable' } }, { status: 503 });
    return Response.json({ data: [{ id: '234' }] });
  }
  if (edge === 'adsets' && !status) {
    if (url.searchParams.get('after') === 'page2') return Response.json({ data: [{ id: '456' }] });
    return Response.json({ data: [], paging: { next: 'next', cursors: { after: 'page2' } } });
  }
  return Response.json({ data: [] });
};
