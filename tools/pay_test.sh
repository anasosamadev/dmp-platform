#!/usr/bin/env bash
# اختبار الدفع المقدم
B=http://localhost:8090
cd /tmp
rm -f m.jar ad.jar

curl -s -c m.jar -H 'Content-Type: application/json' \
  -d '{"email":"admin@dmp.local","password":"dmp-admin-2026","scope":"admin"}' $B/api/auth/login > /dev/null
MCSRF=$(curl -s -b m.jar $B/api/me | jq -r .csrf)

echo "== pending campaigns with payment =="
curl -s -b m.jar "$B/api/admin/campaigns?status=pending" | jq -c '.campaigns[] | {title, payment_status, ref: .payment_ref, status}'

CLAIMED=$(curl -s -b m.jar "$B/api/admin/campaigns?status=pending" | jq -r '.campaigns[] | select(.payment_status=="claimed") | .id')
UNPAID=$(curl -s -b m.jar "$B/api/admin/campaigns?status=pending" | jq -r '.campaigns[] | select(.payment_status=="unpaid") | .id')

echo "== approve unpaid (should be blocked) =="
curl -s -b m.jar -H 'Content-Type: application/json' -H "x-csrf: $MCSRF" -d '{}' $B/api/admin/campaigns/$UNPAID/approve | jq -c .

echo "== confirm payment =="
curl -s -b m.jar -H 'Content-Type: application/json' -H "x-csrf: $MCSRF" \
  -d '{"action":"confirm","note":"اتأكد التحويل"}' $B/api/admin/campaigns/$CLAIMED/payment | jq -c '{ok, payment_status: .campaign.payment_status, paid: (.campaign.paid_at != null)}'

echo "== approve after payment =="
curl -s -b m.jar -H 'Content-Type: application/json' -H "x-csrf: $MCSRF" -d '{}' $B/api/admin/campaigns/$CLAIMED/approve | jq -c '{ok, status: .campaign.status}'

echo "== advertiser pays =="
curl -s -c ad.jar -H 'Content-Type: application/json' -d '{"email":"sport@demo.example","password":"DemoPass12345"}' $B/api/auth/login > /dev/null
ACSRF=$(curl -s -b ad.jar $B/api/me | jq -r .csrf)
curl -s -b ad.jar -H 'Content-Type: application/json' -H "x-csrf: $ACSRF" \
  -d '{"method":"vodafone","ref":"VF-9911","note":"حوّلت من محفظتي"}' $B/api/campaigns/$UNPAID/pay | jq -c '{ok, payment_status: .campaign.payment_status, ref: .campaign.payment_ref}'

echo "== payment methods =="
curl -s -b ad.jar $B/api/payment-methods | jq -c '.methods[] | {key, label, value}'

echo "== overview counters =="
curl -s -b m.jar $B/api/admin/overview | jq -c '.totals | {payments_claimed, payments_unpaid, payments_paid_total}'
