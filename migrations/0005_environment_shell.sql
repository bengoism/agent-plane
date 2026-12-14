ALTER TABLE environments ADD COLUMN allow_shell boolean NOT NULL DEFAULT false;

UPDATE environments SET allow_shell = true, updated_at = now() WHERE slug = 'dev';

INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier,allow_shell,enabled)
VALUES ('browser-office','Browser and office','browser-office','restricted','standard-3',true,true)
ON CONFLICT (slug) DO NOTHING;
