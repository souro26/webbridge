UPDATE `memories` SET `provenance` = 'inferred_from_edit' WHERE `source` = 'user_correction' AND `provenance` = 'explicit_statement';
