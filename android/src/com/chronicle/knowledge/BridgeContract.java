package com.chronicle.knowledge;

import org.json.JSONArray;
import org.json.JSONObject;

final class BridgeContract {
    private static final String UUID = "[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}";
    private static final String REVISION = "[a-f0-9]{64}";
    private static final String ID = "[a-zA-Z0-9_-]{1,100}";

    private BridgeContract() {}

    static JSONObject parse(String operation, String payload) throws Exception {
        JSONObject input = new JSONObject(payload);
        switch (operation) {
            case "noteWindow" -> check(input.opt("journal") instanceof Boolean &&
                    input.opt("offset") instanceof Integer offset && offset >= 0, "列表范围无效");
            case "noteAfterDelete" -> token(input, "id", input.getBoolean("journal") ? UUID : ID, false);
            case "notePage" -> {
                check(input.opt("journal") instanceof Boolean, "列表类型无效");
                JSONArray ids = input.optJSONArray("ids");
                check(ids != null && ids.length() <= 40, "每次最多读取 40 条");
                for (int i = 0; i < ids.length(); i++) {
                    check(ids.opt(i) instanceof String id && id.matches(input.getBoolean("journal") ? UUID : ID), "列表标识无效");
                }
            }
            case "journalTag", "knowledgeTag" -> {
                String tagId = operation.equals("journalTag") ? UUID : ID;
                boolean noId = input.isNull("id") || "".equals(input.opt("id"));
                boolean deleted = input.optBoolean("deleted");
                String action = input.has("action") ? input.optString("action") :
                        deleted ? "delete" : noId ? "create" : "update";
                switch (action) {
                    case "create" -> {
                        check(noId && !deleted, "新建标签不能指定标识");
                        input.put("id", JSONObject.NULL);
                    }
                    case "update", "delete" -> {
                        token(input, "id", tagId, false);
                        check(action.equals("delete") == deleted, "标签操作无效");
                    }
                    default -> throw new Library.UserError("标签操作无效");
                }
                if (input.has("parentId")) token(input, "parentId", tagId, true);
                if (input.has("name")) string(input, "name");
            }
            case "outboxWorkGet", "outboxWorkBegin", "outboxWorkDrop", "outboxWorkSave", "outboxWorkDelete" -> {
                token(input, "id", ID, false);
                if (operation.endsWith("Drop") || operation.endsWith("Save") || operation.endsWith("Delete")) {
                    token(input, "revision", REVISION + "|" + UUID, operation.endsWith("Save"));
                    if (input.has("confirmedRevision")) token(input, "confirmedRevision", REVISION, false);
                }
            }
            case "journalGet", "journalReview", "journalBegin" -> token(input, "id", UUID, false);
            case "journalSave" -> {
                token(input, "id", UUID, false);
                token(input, "revision", REVISION + "|" + UUID, true);
                if (input.has("confirmedRevision")) token(input, "confirmedRevision", REVISION, false);
                string(input, "date");
                document(input);
            }
            case "journalDelete" -> {
                token(input, "id", UUID, false);
                token(input, "revision", REVISION + "|" + UUID, false);
                string(input, "date");
                string(input, "title");
            }
            case "outboxWorkUpload", "journalUpload", "outboxUpload", "upload" -> {
                token(input, "id", operation.equals("journalUpload") ? UUID : ID, false);
                string(input, "mime");
                string(input, "data");
            }
            case "outboxWorkDiscard", "journalDiscard", "outboxDiscard", "discard" -> {
                token(input, "id", operation.equals("journalDiscard") ? UUID : ID, false);
                token(input, "name", Library.IMAGE_NAME, false);
            }
            case "outboxBegin", "outboxReview" -> token(input, "id", ID, false);
            case "outboxDelete", "outboxUpdate" -> {
                token(input, "id", ID, false);
                token(input, "revision", REVISION + "|" + UUID, false);
                if (operation.equals("outboxUpdate")) {
                    document(input);
                    token(input, "metadataVersion", REVISION, false);
                    check(input.opt("changes") instanceof JSONArray, "缺少修改字段");
                    if (input.has("confirmedRevision")) {
                        token(input, "confirmedRevision", REVISION, false);
                        token(input, "confirmedMetadata", REVISION, false);
                    }
                } else if (input.getString("revision").matches(REVISION)) {
                    token(input, "metadataVersion", REVISION, false);
                    token(input, "impact", REVISION, false);
                }
            }
            case "outboxSave", "save" -> {
                token(input, "id", operation.equals("save") ? ID : UUID, false);
                if (operation.equals("save")) token(input, "revision", REVISION, true);
                document(input);
            }
            case "delete" -> {
                token(input, "id", ID, false);
                token(input, "revision", REVISION, false);
                token(input, "metadataVersion", REVISION, false);
                token(input, "impact", REVISION, false);
            }
            case "get", "workNote" -> token(input, "id", ID, false);
            case "syncNext", "importNext" -> string(input, "after");
            default -> { }
        }
        return input;
    }

    private static void document(JSONObject input) throws Exception {
        string(input, "title");
        check(input.opt("tagIds") instanceof JSONArray && input.opt("document") instanceof JSONObject,
                "正文或标签格式无效");
    }

    private static void token(JSONObject input, String field, String pattern, boolean nullable) throws Exception {
        if (nullable && input.has(field) && input.isNull(field)) return;
        check(input.opt(field) instanceof String value && value.matches(pattern), "标识或修订值无效：" + field);
    }

    private static void string(JSONObject input, String field) throws Exception {
        check(input.opt(field) instanceof String, "字段格式无效：" + field);
    }

    private static void check(boolean valid, String message) throws Library.UserError {
        if (!valid) throw new Library.UserError(message);
    }
}
