; Swift tags. Based on tree-sitter-swift queries/tags.scm (reworked so each definition node is captured
; itself; extensions qualify their members in code).

(protocol_declaration
  name: (type_identifier) @name) @definition.interface

(class_declaration
  declaration_kind: "enum"
  name: (type_identifier) @name) @definition.enum

(class_declaration
  declaration_kind: ["class" "struct" "actor"]
  name: (type_identifier) @name) @definition.class

(function_declaration
  name: (simple_identifier) @name) @definition.function

(protocol_function_declaration
  name: (simple_identifier) @name) @definition.method

(init_declaration
  name: "init" @name) @definition.method

(deinit_declaration
  "deinit" @name) @definition.method

(typealias_declaration
  name: (type_identifier) @name) @definition.type

; references

(call_expression
  .
  (simple_identifier) @name) @reference.call

(call_expression
  .
  (navigation_expression
    suffix: (navigation_suffix
      suffix: (simple_identifier) @name))) @reference.call

(inheritance_specifier
  inherits_from: (user_type (type_identifier) @name .)) @reference.implementation

(user_type (type_identifier) @name .) @reference.type

; imports

(import_declaration) @import
