-- Earlier imports could supply update results. Keep discovery metadata but
-- require a fresh server-side registry check before a Compose pin can be changed.
UPDATE services
SET metadata = json_remove(metadata, '$.hasUpdate', '$.latestVersion', '$.updateCheckedAt', '$.verifiedTagUpdate')
WHERE json_type(metadata, '$.hasUpdate') IS NOT NULL
   OR json_type(metadata, '$.latestVersion') IS NOT NULL
   OR json_type(metadata, '$.updateCheckedAt') IS NOT NULL
   OR json_type(metadata, '$.verifiedTagUpdate') IS NOT NULL;
