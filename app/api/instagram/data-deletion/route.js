import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getInstagramConfig } from '@/lib/instagram/config';
import { parseSignedRequest } from '@/lib/messenger/webhook';
import { handleInstagramDataDeletion } from '@/lib/instagram/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * Instagram "Data deletion request URL". Deletes the Instagram user's conversations/messages
 * stored in Zyro, wipes tokens, and returns Meta's required { url, confirmation_code }.
 */
export async function POST(request) {
    const { appSecret, metaAppSecret, appUrl } = getInstagramConfig();
    let signed = null;
    try {
        signed = (await request.formData()).get('signed_request');
    } catch {
        signed = null;
    }
    const data = parseSignedRequest(signed, appSecret) || parseSignedRequest(signed, metaAppSecret);
    if (!data?.user_id) return new Response('Invalid request', { status: 400 });
    if (!supabaseAdmin) return new Response('Server not configured', { status: 500 });

    const confirmationCode = crypto.randomBytes(8).toString('hex');
    await handleInstagramDataDeletion(supabaseAdmin, data.user_id, confirmationCode);
    return NextResponse.json({ url: `${appUrl}/privacy?deletion=${confirmationCode}`, confirmation_code: confirmationCode });
}
