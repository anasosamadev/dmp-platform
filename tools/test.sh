#!/usr/bin/env bash
# اختبار سريع لكل المسارات الأساسية
B=http://localhost:8090
cd /tmp
rm -f m.jar p.jar ad.jar

echo "== static portals =="
curl -s -o /dev/null -w '/client/ %{http_code}\n' $B/client/
curl -s -o /dev/null -w '/admin/ %{http_code}\n' $B/admin/
curl -s -o /dev/null -w '/admin/login.html %{http_code}\n' $B/admin/login.html

echo "== admin login (scope=admin) =="
curl -s -c m.jar -H 'Content-Type: application/json' \
  -d '{"email":"admin@dmp.local","password":"dmp-admin-2026","scope":"admin"}' $B/api/auth/login | jq -c '{ok, role:.user.role, scope}'

echo "== admin login with publisher creds =="
curl -s -H 'Content-Type: application/json' \
  -d '{"email":"anas.test@example.com","password":"DemoPass12345","scope":"admin"}' $B/api/auth/login | jq -c .

echo "== admin in client portal =="
curl -s -H 'Content-Type: application/json' \
  -d '{"email":"admin@dmp.local","password":"dmp-admin-2026"}' $B/api/auth/login | jq -c .

echo "== publisher login (client) =="
curl -s -c p.jar -H 'Content-Type: application/json' \
  -d '{"email":"anas.test@example.com","password":"DemoPass12345"}' $B/api/auth/login | jq -c '{ok, role:.user.role, scope}'

echo "== publisher cookie on admin API =="
curl -s -o /dev/null -w 'client session -> admin api: %{http_code}\n' -b p.jar $B/api/admin/overview

echo "== admin overview =="
curl -s -b m.jar $B/api/admin/overview | jq -c '.totals | {publishers, advertisers, apps, pending, active_campaigns}'

echo "== advertiser login =="
curl -s -c ad.jar -H 'Content-Type: application/json' \
  -d '{"email":"sport@demo.example","password":"DemoPass12345"}' $B/api/auth/login | jq -c '{ok, role:.user.role, scope}'

echo "== publisher overview =="
curl -s -b p.jar $B/api/publisher/overview | jq -c '.totals'
