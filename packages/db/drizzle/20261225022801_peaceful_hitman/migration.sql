CREATE TABLE "op_skip" (
	"date" date PRIMARY KEY,
	"reason" text,
	"record_attendance" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
